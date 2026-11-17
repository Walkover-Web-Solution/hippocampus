import { randomUUID } from 'crypto';
import { copyFileSync, existsSync, readFileSync } from 'fs';
import path from 'path';
import { loadApproach } from '../approaches/registry';
import { answer } from '../core/answer';
import { DATA_DIR } from '../core/embed';
import { IdentityDirectory } from '../core/identity';
import { defaultScope, readableScopes, writableScopes } from '../core/scope';
import type { MemoryApproach, MemoryGraph, PersonRef, RawMessage, RecalledMemory, Scope, Turn } from '../core/types';
import { EventLog, MemoryEvent, classifyNote } from './events';
import { OrgWorld, findOrg, normalizeWorld, orgSpaces, orgView, personalSpace, spaceOwner } from './orgs';

export type { World } from './orgs';

// The memory service behind the MCP tools and the UI: who is asking (world.json) and in which org, which
// memory version handles it, and a record of every request and what the version did with it. A request only
// ever sees its org's people, teams and memory spaces.

export const MCP_DIR = path.join(DATA_DIR, 'mcp');

// Shown first in the UI; any registered approach name also works.
export const FEATURED_VERSIONS = [
    'temporal-kg+vecmatch+rank+serial+crowd+gemma+link+consolidate',
    'temporal-kg+vecmatch+rank+serial+crowd+gemma+link',
    'temporal-kg+vecmatch+rank+serial+lexical',
    'temporal-kg+vecmatch',
    'claims-pg+gate+router',
    'naive',
];

export interface Identity {
    person: PersonRef;
    teamId: string | null;
    orgId: string;
}

export interface RememberRequest {
    version: string;
    // id, slug or name; none: the default org.
    org?: string | null;
    person?: string;
    team?: string | null;
    // user: the person said it; agent: an agent inferred it (stored as unconfirmed).
    kind?: 'user' | 'agent';
    agent?: string;
    turns: Turn[];
    context?: Turn[];
    // The user confirmed the assistant turn (asked to save it): its details count as theirs.
    assistantConfirmed?: boolean;
    // Someone else's words the person's agent read and saved: who said them and where.
    relayed?: { saidBy: string; where: string | null };
    // ISO time the message happened; default now. Same time + different people = a concurrent write.
    occurredAt?: string;
    source: MemoryEvent['source'];
    client?: string | null;
    group?: string;
}

export interface RecallRequest {
    version: string;
    org?: string | null;
    person?: string;
    team?: string | null;
    query: string;
    asOf?: string | null;
    includeProposed?: boolean;
    topK?: number;
    // Reads see what was written up to this time; default: now, or the latest write if that is later.
    now?: string;
    // Also write an answer from the memories (the eval's shared answerer), as a chat reply.
    answer?: boolean;
    source: MemoryEvent['source'];
    client?: string | null;
    group?: string;
}

export class MemoryService {
    readonly events: EventLog;
    private approaches = new Map<string, Promise<MemoryApproach>>();
    // One writer per version, in arrival order, like a queue consumer: a write sees the ones before it.
    private queues = new Map<string, Promise<unknown>>();
    private latestWrite = new Map<string, string>();
    private worldFile: string;

    constructor(files: { events?: string; world?: string } = {}) {
        this.events = new EventLog(files.events ?? path.join(MCP_DIR, 'events.jsonl'));
        this.worldFile = files.world ?? path.join(MCP_DIR, 'world.json');
        for (const e of this.events.list(100000)) {
            if (e.kind === 'remember' && e.message) this.noteWrite(e.version, e.message.occurredAt);
        }
    }

    world(): OrgWorld {
        if (!existsSync(this.worldFile)) copyFileSync(path.join(__dirname, 'world.example.json'), this.worldFile);
        // Editors like Notepad (and PowerShell's Set-Content) may add a byte-order mark.
        return normalizeWorld(JSON.parse(readFileSync(this.worldFile, 'utf8').replace(/^﻿/, '')));
    }

    // The org's people, teams and memberships only: what its memory may know about.
    private directory(world: OrgWorld, orgId: string): IdentityDirectory {
        const view = orgView(world, orgId);
        return new IdentityDirectory(view.people, view.teams, view.memberships.map((m) => ({ ...m, validFrom: new Date(0), validTo: null })));
    }

    // org: id, slug or name, none for the default; person: id, name or alias, who must be a member of the org;
    // team: one of the org's teams by id or name, "none"/"" for no team, undefined for the default.
    identity(person?: string, team?: string | null, org?: string | null): Identity {
        const world = this.world();
        const o = findOrg(world, org);
        const view = orgView(world, o.id);
        const found = this.directory(world, o.id).resolvePerson(person ?? world.defaults.person);
        if (!found) throw new Error(`Unknown person "${person}" in ${o.name}. Members: ${view.people.map((p) => p.id).join(', ')}`);
        const wanted = team === undefined ? (o.id === world.defaults.org ? world.defaults.team : null) : team;
        if (wanted === null || wanted === '' || wanted === 'none') return { person: found, teamId: null, orgId: o.id };
        const t = view.teams.find((x) => x.id === wanted || x.name.toLowerCase() === wanted.toLowerCase());
        if (!t) throw new Error(`Unknown team "${wanted}" in ${o.name}. Known: ${view.teams.map((x) => `${x.id} (${x.name})`).join(', ')}`);
        return { person: found, teamId: t.id, orgId: o.id };
    }

    // What the person can read in the org now: their personal space there and the active team.
    private readable(world: OrgWorld, who: Identity, at: Date): Scope[] {
        return readableScopes(this.directory(world, who.orgId), who.person.id, who.teamId, at, personalSpace(world, who.orgId, who.person.id));
    }

    async approach(version: string): Promise<MemoryApproach> {
        let loading = this.approaches.get(version);
        if (!loading) {
            loading = loadApproach(version).then(async (approach) => {
                await approach.init();
                return approach;
            });
            loading.catch(() => this.approaches.delete(version));
            this.approaches.set(version, loading);
        }
        return loading;
    }

    // Every version writes into its own partition of the shared stores: "team:t-core~<version>".
    private ns(version: string, scope: Scope): Scope {
        return `${scope}~${version}`;
    }

    private plain(version: string, text: string): string {
        return text.split(`~${version}`).join('');
    }

    private noteWrite(version: string, occurredAt: string) {
        if (occurredAt > (this.latestWrite.get(version) ?? '')) this.latestWrite.set(version, occurredAt);
    }

    // Queues the write and returns its event at once; `done` settles when the version has processed it.
    remember(req: RememberRequest): { event: MemoryEvent; done: Promise<MemoryEvent> } {
        const who = this.identity(req.person, req.team, req.org);
        const { person, teamId } = who;
        const occurredAt = new Date(req.occurredAt ?? Date.now()).toISOString();
        const id = randomUUID();
        const event = this.events.record({
            id, group: req.group ?? id, at: new Date().toISOString(), version: req.version, source: req.source, client: req.client ?? null,
            kind: 'remember', org: who.orgId, person: person.id, team: teamId, status: 'queued',
            message: {
                kind: req.kind ?? 'user', agent: req.agent ?? req.client ?? 'manual', occurredAt, turns: req.turns, context: req.context ?? [],
                ...(req.assistantConfirmed ? { assistantConfirmed: true } : {}),
                ...(req.relayed ? { relayed: req.relayed } : {}),
            },
        });
        this.noteWrite(req.version, occurredAt);

        const previous = this.queues.get(req.version) ?? Promise.resolve();
        const done = previous.then(() => this.process(event, who));
        this.queues.set(req.version, done.catch(() => undefined));
        return { event, done };
    }

    // An app opened a connection for the person (MCP initialize): who, in which org, with which app. Lets the
    // admin view tell people who are connected but never use the memory from people who never connected.
    connected(req: { version: string; org?: string | null; person?: string; team?: string | null; client: string | null; source: MemoryEvent['source'] }): MemoryEvent {
        const who = this.identity(req.person, req.team, req.org);
        const id = randomUUID();
        return this.events.record({
            id, group: id, at: new Date().toISOString(), version: req.version, source: req.source, client: req.client,
            kind: 'connect', org: who.orgId, person: who.person.id, team: who.teamId, status: 'done',
        });
    }

    private async process(event: MemoryEvent, who: Identity): Promise<MemoryEvent> {
        const { person, teamId, orgId } = who;
        const started = Date.now();
        this.events.update(event, { status: 'running' });
        try {
            const version = event.version;
            const approach = await this.approach(version);
            const world = this.world();
            const dir = this.directory(world, orgId);
            const personal = personalSpace(world, orgId, person.id);
            const message = event.message!;
            const at = new Date(message.occurredAt);
            const msg: RawMessage = {
                id: event.id, kind: message.kind, actorPersonId: person.id, actorName: person.name, actorAgent: message.agent,
                activeTeamId: teamId, activeTeamName: teamId ? dir.team(teamId).name : null, sessionId: null,
                turns: message.turns, context: message.context, occurredAt: message.occurredAt,
                ...(message.assistantConfirmed ? { assistantConfirmed: true } : {}),
                ...(message.relayed ? { relayed: message.relayed } : {}),
            };
            const result = await approach.ingest(msg, {
                writableScopes: writableScopes(dir, person.id, teamId, at, personal).map((s) => this.ns(version, s)),
                defaultScope: this.ns(version, defaultScope(dir, person.id, teamId, at, personal)),
                teamRole: teamId ? dir.roleIn(person.id, teamId, at) : null,
                now: at,
                directory: dir.directory(),
            });
            const steps = result.notes.map((note) => classifyNote(this.plain(version, note)));
            return this.events.update(event, { status: 'done', steps, ms: Date.now() - started });
        } catch (error: any) {
            return this.events.update(event, { status: 'error', error: error?.message ?? String(error), ms: Date.now() - started });
        }
    }

    async recall(req: RecallRequest): Promise<MemoryEvent> {
        const who = this.identity(req.person, req.team, req.org);
        const { person, teamId } = who;
        const latest = this.latestWrite.get(req.version);
        const realNow = new Date().toISOString();
        const now = req.now ? new Date(req.now).toISOString() : latest && latest > realNow ? latest : realNow;
        const query = { text: req.query, asOf: req.asOf ? new Date(req.asOf).toISOString() : null, includeProposed: req.includeProposed ?? false, topK: req.topK ?? 8, now };
        const id = randomUUID();
        const event = this.events.record({
            id, group: req.group ?? id, at: realNow, version: req.version, source: req.source, client: req.client ?? null,
            kind: 'recall', org: who.orgId, person: person.id, team: teamId, status: 'running', query,
        });
        const started = Date.now();
        try {
            const approach = await this.approach(req.version);
            const world = this.world();
            const dir = this.directory(world, who.orgId);
            const scopes = this.readable(world, who, new Date(now));
            const result = await approach.recall({
                asPersonId: person.id, activeTeamId: teamId, query: query.text, now, asOf: query.asOf,
                includeProposed: query.includeProposed, topK: query.topK,
                readableScopes: scopes.map((s) => this.ns(req.version, s)), directory: dir.directory(),
            });
            const memories = result.memories.map((m) => this.plainMemory(req.version, m));
            const ms = Date.now() - started; // recall alone, without the answer
            const reply = req.answer ? await answer(query.text, memories, now, query.asOf, person, dir.directory(), 'helpful') : undefined;
            return this.events.update(event, { status: 'done', memories, ms, answer: reply });
        } catch (error: any) {
            return this.events.update(event, { status: 'error', error: error?.message ?? String(error), ms: Date.now() - started });
        }
    }

    // Everything the person can currently see in this version (not recorded as an event).
    async list(version: string, person?: string, team?: string | null, asOf?: string | null, org?: string | null): Promise<RecalledMemory[]> {
        const who = this.identity(person, team, org);
        const approach = await this.approach(version);
        const scopes = this.readable(this.world(), who, new Date()).map((s) => this.ns(version, s));
        const memories = await approach.snapshot(scopes, asOf ? new Date(asOf) : undefined);
        return memories.map((m) => this.plainMemory(version, m));
    }

    // The version's entities and the facts between them, as the person sees them (null: no graph to show).
    // "Now" is the current time or the latest write, whichever is later, as for recall.
    // everyone: every member's personal memory and every team's in the org (the admin's see-all view while testing).
    async graph(version: string, person?: string, team?: string | null, asOf?: string | null, history = false, everyone = false, org?: string | null): Promise<MemoryGraph | null> {
        const who = this.identity(person, team, org);
        const approach = await this.approach(version);
        if (!approach.inspectGraph) return null;
        const latest = this.latestWrite.get(version);
        const realNow = new Date().toISOString();
        const at = new Date(asOf ?? (latest && latest > realNow ? latest : realNow));
        const world = this.world();
        const scopes = (everyone ? orgSpaces(world, who.orgId) : this.readable(world, who, at)).map((s) => this.ns(version, s));
        const g = await approach.inspectGraph(scopes, at, history);
        const plain = (text: string) => this.plain(version, text);
        const names = new Map(world.people.map((p) => [p.id, p.name]));
        // Entities are stored once per memory space (team, personal), so the same person or thing can appear
        // in both. The view shows one node per key ("person:p-ankit"); each fact keeps its own scope.
        const viewId = (id: string) => plain(id).replace(/^(personal|team):[^|]+\|/, '');
        const nodes = new Map<string, MemoryGraph['nodes'][number]>();
        for (const n of g.nodes) {
            const id = viewId(n.id);
            const seen = nodes.get(id);
            nodes.set(id, seen
                ? { ...seen, aliases: [...new Set([...seen.aliases, ...n.aliases])], profile: seen.profile ?? (n.profile ? plain(n.profile) : null) }
                : { ...n, id, name: plain(n.name), profile: n.profile ? plain(n.profile) : null });
        }
        return {
            nodes: [...nodes.values()],
            edges: g.edges.map((e) => ({
                ...e, id: plain(e.id), source: viewId(e.source), target: viewId(e.target), text: plain(e.text),
                scope: plain(e.scope) as Scope, author: e.author ? names.get(e.author) ?? e.author : null,
            })),
        };
    }

    // What waits in working memory for this person: the active team's buffer and their own (null: the
    // version has no working memory).
    async workingMemory(version: string, person?: string, team?: string | null, everyone = false, org?: string | null) {
        const who = this.identity(person, team, org);
        const approach = await this.approach(version);
        if (!approach.workingMemory) return null;
        const world = this.world();
        const scopes = (everyone ? orgSpaces(world, who.orgId) : this.readable(world, who, new Date())).map((s) => this.ns(version, s));
        return (await approach.workingMemory(scopes)).map((w) => ({ ...w, id: this.plain(version, w.id), scope: this.plain(version, w.scope) as Scope }));
    }

    // Consolidate (or dream over) the active team's scope and the person's own, now; recorded as an event.
    async maintain(version: string, kind: 'consolidate' | 'dream', person?: string, team?: string | null, source: MemoryEvent['source'] = 'ui', org?: string | null): Promise<MemoryEvent> {
        const identity = this.identity(person, team, org);
        const { person: who, teamId } = identity;
        const id = randomUUID();
        const event = this.events.record({ id, group: id, at: new Date().toISOString(), version, source, client: 'ui', kind, org: identity.orgId, person: who.id, team: teamId, status: 'running' });
        const started = Date.now();
        try {
            const approach = await this.approach(version);
            const run = kind === 'consolidate' ? approach.consolidate?.bind(approach) : approach.dream?.bind(approach);
            if (!run) throw new Error(`${version} has no ${kind === 'consolidate' ? 'working memory' : 'dream pass'} (try a +consolidate version)`);
            const world = this.world();
            const dir = this.directory(world, identity.orgId);
            const latest = this.latestWrite.get(version);
            const now = new Date(latest && latest > new Date().toISOString() ? latest : Date.now());
            const notes: string[] = [];
            for (const scope of writableScopes(dir, who.id, teamId, now, personalSpace(world, identity.orgId, who.id))) {
                notes.push(...(await run(this.ns(version, scope), dir.directory(), now)));
            }
            const steps = (notes.length ? notes : ['nothing waiting']).map((n) => classifyNote(this.plain(version, n)));
            return this.events.update(event, { status: 'done', steps, ms: Date.now() - started });
        } catch (error: any) {
            return this.events.update(event, { status: 'error', error: error?.message ?? String(error), ms: Date.now() - started });
        }
    }

    // Records work the server did on its own (filing working memory, dreaming) as an event of one memory space,
    // so the admin view can follow it like a save.
    private recordSystem(version: string, kind: 'consolidate' | 'dream', scope: string, client: string, notes: string[], ms: number | undefined, error?: string) {
        const id = randomUUID();
        const { orgId, personId: person } = spaceOwner(this.world(), scope);
        const event = this.events.record({
            id, group: id, at: new Date().toISOString(), version, source: 'system', client, kind, org: orgId,
            person: person ?? 'system', team: person ? null : scope.replace(/^team:/, ''), status: error ? 'error' : 'done',
        });
        this.events.update(event, { steps: notes.map((n) => classifyNote(n)), ...(ms !== undefined ? { ms } : {}), ...(error ? { error } : {}) });
    }

    // Files every buffer of the version that has waited past its maximum age. It runs in the version's write
    // queue, after any saves already waiting, so it never races them. Records one event per memory space filed.
    fileOverdue(version: string): Promise<{ notes: number; ms: number }> {
        const previous = this.queues.get(version) ?? Promise.resolve();
        const done = previous.then(async () => {
            const started = Date.now();
            const approach = await this.approach(version);
            if (!approach.consolidateOverdue) return { notes: 0, ms: 0 };
            // Each buffer is filed with its own org's people.
            const world = this.world();
            const peopleOf = (scope: Scope) => this.directory(world, spaceOwner(world, scope).orgId).directory();
            const notes = (await approach.consolidateOverdue(new Date(), peopleOf, `~${version}`)).map((n) => this.plain(version, n));
            const ms = Date.now() - started;
            // Each filing's notes start with "consolidated N message(s) from <scope>".
            const filings: { scope: string; notes: string[] }[] = [];
            for (const note of notes) {
                const start = /^consolidated \d+ message\(s\) from (\S+)/.exec(note);
                if (start) filings.push({ scope: start[1], notes: [note] });
                else filings[filings.length - 1]?.notes.push(note);
            }
            for (const f of filings) this.recordSystem(version, 'consolidate', f.scope, 'timer', f.notes, filings.length === 1 ? ms : undefined);
            return { notes: notes.length, ms };
        });
        this.queues.set(version, done.catch(() => undefined));
        return done;
    }

    // Files one buffer now (e.g. "personal:p-ankit"), whatever its size, in the version's write queue.
    fileScope(version: string, scope: Scope): Promise<{ notes: string[]; ms: number }> {
        const previous = this.queues.get(version) ?? Promise.resolve();
        const done = previous.then(async () => {
            const started = Date.now();
            const approach = await this.approach(version);
            if (!approach.consolidate) throw new Error(`${version} has no working memory`);
            const world = this.world();
            const people = this.directory(world, spaceOwner(world, scope).orgId).directory();
            const notes = (await approach.consolidate(this.ns(version, scope), people)).map((n) => this.plain(version, n));
            const ms = Date.now() - started;
            if (notes.length) this.recordSystem(version, 'consolidate', scope, 'admin', notes, ms);
            return { notes, ms };
        });
        this.queues.set(version, done.catch(() => undefined));
        return done;
    }

    private timer: NodeJS.Timeout | null = null;

    // The working-memory timer of a live server: every minute, file whatever has waited too long, so that
    // reads never have to. One pass at a time; a slow filing just delays the next pass.
    startFilingTimer(versions: string[], everyMs = 60_000) {
        let busy = false;
        this.timer = setInterval(async () => {
            if (busy) return;
            busy = true;
            try {
                for (const version of versions) {
                    const { notes, ms } = await this.fileOverdue(version);
                    if (notes) console.log(`working memory: filed overdue messages for ${version} (${notes} notes, ${ms} ms)`);
                }
            } catch (error: any) {
                console.error(`working memory: filing failed: ${error?.message ?? error}`);
            } finally {
                busy = false;
            }
        }, everyMs);
        this.timer.unref();
    }

    // One dream over every memory space of the version (each person's, each team's), in the write queue.
    // orgId: only that org's spaces (an org admin's run); none: every org (the nightly run).
    dreamAll(version: string, client: 'timer' | 'admin' = 'admin', orgId?: string): Promise<{ scopes: number; notes: string[]; ms: number }> {
        const previous = this.queues.get(version) ?? Promise.resolve();
        const done = previous.then(async () => {
            const started = Date.now();
            const approach = await this.approach(version);
            if (!approach.dream) return { scopes: 0, notes: [], ms: 0 };
            const world = this.world();
            const notes: string[] = [];
            let count = 0;
            // Org by org, each with only its own people.
            for (const org of world.orgs.filter((o) => !orgId || o.id === orgId)) {
                const directory = this.directory(world, org.id).directory();
                for (const scope of orgSpaces(world, org.id)) {
                    count++;
                    const began = Date.now();
                    const out = (await approach.dream(this.ns(version, scope), directory, new Date())).map((n) => this.plain(version, n));
                    notes.push(...out.map((n) => `${scope}: ${n}`));
                    // Only spaces where dreaming did something get an event.
                    if (out.some((n) => !n.startsWith('nothing to '))) this.recordSystem(version, 'dream', scope, client, out, Date.now() - began);
                }
            }
            return { scopes: count, notes, ms: Date.now() - started };
        });
        this.queues.set(version, done.catch(() => undefined));
        return done;
    }

    private dreamTimer: NodeJS.Timeout | null = null;

    // Dreams once a day at `atUtc` ("HH:MM"), over every memory space of the versions. Checked each minute;
    // a missed time (server down) is not caught up, the next night runs as usual.
    startDreamTimer(versions: string[], atUtc: string) {
        let lastDay = '';
        this.dreamTimer = setInterval(async () => {
            const now = new Date();
            const day = now.toISOString().slice(0, 10);
            if (now.toISOString().slice(11, 16) !== atUtc || lastDay === day) return;
            lastDay = day;
            for (const version of versions) {
                try {
                    const { scopes, notes, ms } = await this.dreamAll(version, 'timer');
                    console.log(`dreaming: ${version}: ${scopes} memory spaces in ${ms} ms`);
                    for (const note of notes) console.log(`  ${note}`);
                } catch (error: any) {
                    console.error(`dreaming failed for ${version}: ${error?.message ?? error}`);
                }
            }
        }, 60_000);
        this.dreamTimer.unref();
    }

    private plainMemory(version: string, m: RecalledMemory): RecalledMemory {
        return { ...m, scope: this.plain(version, m.scope) as Scope, text: this.plain(version, m.text) };
    }

    async close() {
        if (this.timer) clearInterval(this.timer);
        if (this.dreamTimer) clearInterval(this.dreamTimer);
        await Promise.allSettled([...this.queues.values()]);
        for (const loading of this.approaches.values()) {
            try {
                await (await loading).close();
            } catch {
                // already failed to load
            }
        }
    }
}
