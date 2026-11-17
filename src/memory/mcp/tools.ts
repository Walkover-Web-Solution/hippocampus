import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
// The SDK's types are written against "zod/v3"; importing the same path keeps one set of declarations.
import { z } from 'zod/v3';
import { formatMemories } from '../core/answer';
import type { RecalledMemory } from '../core/types';
import type { MemoryEvent } from './events';
import { orgView } from './orgs';
import { PromptSet, promptSet } from './prompts';
import { MemoryService } from './service';

// The MCP face of one memory version. Identity (who is speaking, in which org, which team they're in) comes
// from the connection (URL query or stdio flags); every tool can override the team, never the org. All text
// the agent reads comes from a prompt set (prompts.ts).

export interface Connection {
    version: string;
    // id, slug or name; none: the default org.
    org?: string | null;
    person?: string;
    team?: string | null;
    source: MemoryEvent['source'];
    // The app, when known from outside this server instance: over stateless HTTP each request gets a new
    // server, so only the request that initializes knows the app's name; the server remembers it per person.
    client?: string | null;
}

export function recallText(memories: RecalledMemory[], prompts: PromptSet): string {
    if (memories.length === 0) return prompts.noMemories;
    const text = formatMemories(memories);
    return prompts.statusLegend && memories.some((m) => m.status !== 'current') ? `${text}\n\n${prompts.statusLegend}` : text;
}

export function buildMcpServer(service: MemoryService, connection: Connection, prompts: PromptSet = promptSet()): McpServer {
    const server = new McpServer({ name: prompts.serverName(connection.version), version: '0.1.0' }, { instructions: prompts.instructions });
    const client = () => server.server.getClientVersion()?.name ?? connection.client ?? null;
    const relay = prompts.remember.relay;
    const team = (override?: string) => (override === undefined ? connection.team : override);
    const teamParam = z.string().optional().describe(prompts.team);

    server.registerTool('remember', {
        title: 'Remember',
        description: prompts.remember.description,
        inputSchema: {
            user_message: z.string().min(1).describe(prompts.remember.userMessage),
            ...(prompts.remember.context ? { context: z.string().optional().describe(prompts.remember.context) } : {}),
            ...(relay ? {
                said_by: z.string().optional().describe(relay.saidBy),
                where: z.string().optional().describe(relay.where),
            } : {}),
            assistant_message: z.string().optional().describe(prompts.remember.assistantMessage),
            inferred: z.boolean().optional().describe(prompts.remember.inferred),
            team: teamParam,
            wait: z.boolean().optional().describe(prompts.remember.wait),
        },
    }, async (args) => {
        const { user_message, assistant_message, inferred, team: teamOverride, wait } = args;
        const text = (key: string) => {
            const v = (args as Record<string, unknown>)[key];
            return typeof v === 'string' ? v.trim() : '';
        };
        const context = text('context');
        // Someone else's words the agent read (Slack, meeting notes, a ticket): credited to them, saved by this person.
        const saidBy = text('said_by');
        const relayed = saidBy ? { saidBy, where: text('where') || null } : undefined;
        const turns = [{ role: 'user' as const, content: user_message }, ...(assistant_message && !relayed ? [{ role: 'assistant' as const, content: assistant_message }] : [])];
        const { event, done } = service.remember({
            version: connection.version, org: connection.org, person: connection.person, team: team(teamOverride), kind: inferred ? 'agent' : 'user',
            agent: client() ?? 'mcp', turns, source: connection.source, client: client(),
            // An agent passes its reply only when the user confirmed something in it (see assistant_message).
            assistantConfirmed: !!assistant_message && !relayed,
            // Stored at the time it is saved, not back-dated: an older message must not replace newer knowledge.
            relayed,
            // The agent's note on who or what the message refers to: earlier conversation, used only to resolve references.
            context: context ? [{ role: 'assistant' as const, content: `In this conversation: ${context}` }] : undefined,
        });
        if (!wait) return { content: [{ type: 'text', text: prompts.queued(connection.version, event.id) }] };
        const result = await done;
        if (result.status === 'error') return { isError: true, content: [{ type: 'text', text: `Memory write failed: ${result.error}` }] };
        const steps = result.steps?.length ? result.steps.map((s) => `- [${s.kind}] ${s.text}`).join('\n') : '- nothing worth remembering was found';
        return { content: [{ type: 'text', text: `Processed in ${result.ms} ms:\n${steps}` }] };
    });

    server.registerTool('recall', {
        title: 'Recall',
        description: prompts.recall.description,
        inputSchema: {
            query: z.string().min(1).describe(prompts.recall.query),
            team: teamParam,
            as_of: z.string().optional().describe(prompts.recall.asOf),
            include_unconfirmed: z.boolean().optional().describe(prompts.recall.includeUnconfirmed),
            limit: z.number().int().min(1).max(30).optional().describe(prompts.recall.limit),
        },
        annotations: { readOnlyHint: true },
    }, async ({ query, team: teamOverride, as_of, include_unconfirmed, limit }) => {
        const result = await service.recall({
            version: connection.version, org: connection.org, person: connection.person, team: team(teamOverride), query, asOf: as_of ?? null,
            includeProposed: include_unconfirmed ?? false, topK: limit ?? 8, source: connection.source, client: client(),
        });
        if (result.status === 'error') return { isError: true, content: [{ type: 'text', text: `Recall failed: ${result.error}` }] };
        return { content: [{ type: 'text', text: recallText(result.memories ?? [], prompts) }] };
    });

    server.registerTool('list_memories', {
        title: 'List memories',
        description: prompts.list,
        inputSchema: { team: teamParam },
        annotations: { readOnlyHint: true },
    }, async ({ team: teamOverride }) => {
        const memories = await service.list(connection.version, connection.person, team(teamOverride), null, connection.org);
        return { content: [{ type: 'text', text: recallText(memories, prompts) }] };
    });

    server.registerTool('whoami', {
        title: 'Who am I',
        description: prompts.whoami,
        inputSchema: {},
        annotations: { readOnlyHint: true },
    }, async () => {
        const { person, teamId, orgId } = service.identity(connection.person, connection.team, connection.org);
        const all = service.world();
        const world = orgView(all, orgId);
        const teamName = (id: string) => world.teams.find((t) => t.id === id)?.name ?? id;
        const teams = world.memberships.filter((m) => m.personId === person.id).map((m) => `${teamName(m.teamId)} (${m.teamId}, ${m.role})`);
        // The org only when there is more than one, so a single-org server reads as before.
        const org = all.orgs.length > 1 ? `Org: ${world.orgs[0].name}. ` : '';
        return { content: [{ type: 'text', text: `You are ${person.name} (${person.id}). ${org}Active team: ${teamId ? `${teamName(teamId)} (${teamId})` : 'none'}. Your teams: ${teams.join(', ') || 'none'}.` }] };
    });

    return server;
}
