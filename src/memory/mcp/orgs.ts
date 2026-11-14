import type { Role, Team } from '../core/identity';
import type { PersonRef, Scope } from '../core/types';

// Orgs: the boundary nothing crosses. A person (one account, keyed by email) can belong to many orgs, and to
// many teams in each; every team belongs to one org. The org a request acts in comes from its connection.
//
// Personal memory is per org. The first org keeps the names written before orgs existed ("personal:p-ankit"),
// so its data needs no migration; every other org's personal spaces carry it ("personal:p-ankit@o-msg91").

export type OrgRole = 'owner' | 'admin' | 'member';

export interface Org {
    id: string;
    name: string;
    // Used in connection URLs (/o/<slug>/mcp/...).
    slug: string;
    // Email domains whose people may join by signing in (off unless listed).
    domains?: string[];
}

export interface OrgMember {
    orgId: string;
    personId: string;
    role: OrgRole;
    // Names this org uses for the person, on top of the person's own aliases.
    aliases?: string[];
}

export interface World {
    orgs?: Org[];
    defaults: { org?: string; person: string; team: string | null };
    people: PersonRef[];
    orgMembers?: OrgMember[];
    teams: (Team & { orgId?: string })[];
    memberships: { personId: string; teamId: string; role: Role }[];
}

// A roster with every org field filled in.
export type OrgWorld = Omit<World, 'orgs' | 'defaults' | 'orgMembers' | 'teams'> & {
    orgs: Org[]; defaults: World['defaults'] & { org: string }; orgMembers: OrgMember[]; teams: (Team & { orgId: string })[];
};

const LEGACY_ORG: Org = { id: 'o-default', name: 'Default', slug: 'default' };

// Rosters written before orgs: one org holding every person and team. A team admin becomes an org admin, as
// "admin" meant admin of the whole roster then.
export function normalizeWorld(world: World): OrgWorld {
    const orgs = world.orgs?.length ? world.orgs : [LEGACY_ORG];
    const org = world.defaults.org && orgs.some((o) => o.id === world.defaults.org) ? world.defaults.org : orgs[0].id;
    const teams = world.teams.map((t) => ({ ...t, orgId: t.orgId ?? org }));
    const orgMembers = world.orgMembers ?? world.people.map((p) => ({
        orgId: org, personId: p.id,
        role: (world.memberships.some((m) => m.personId === p.id && m.role === 'admin') ? 'admin' : 'member') as OrgRole,
    }));
    return { ...world, orgs, defaults: { ...world.defaults, org }, teams, orgMembers };
}

// The org named by id, slug or name; no name means the default org.
export function findOrg(world: OrgWorld, ref?: string | null): Org {
    if (!ref) return world.orgs.find((o) => o.id === world.defaults.org)!;
    const key = ref.toLowerCase();
    const org = world.orgs.find((o) => o.id === ref || o.slug === key || o.name.toLowerCase() === key);
    if (!org) throw new Error(`Unknown org "${ref}". Known: ${world.orgs.map((o) => `${o.slug} (${o.id})`).join(', ')}`);
    return org;
}

export function orgRole(world: OrgWorld, orgId: string, personId: string): OrgRole | null {
    return world.orgMembers.find((m) => m.orgId === orgId && m.personId === personId)?.role ?? null;
}

export const isOrgAdmin = (world: OrgWorld, orgId: string, personId: string) => ['owner', 'admin'].includes(orgRole(world, orgId, personId) ?? '');

export const orgsOf = (world: OrgWorld, personId: string) => world.orgs.filter((o) => orgRole(world, o.id, personId) !== null);

// The org's members, each with the names the org knows them by: the only people its memory ever sees.
export function orgPeople(world: OrgWorld, orgId: string): PersonRef[] {
    return world.orgMembers.filter((m) => m.orgId === orgId).flatMap((m) => {
        const person = world.people.find((p) => p.id === m.personId);
        return person ? [{ ...person, aliases: [...new Set([...person.aliases, ...(m.aliases ?? [])])] }] : [];
    });
}

export const orgTeams = (world: OrgWorld, orgId: string) => world.teams.filter((t) => t.orgId === orgId);

// The roster as one org sees it: its members, its teams and their memberships, as before orgs.
export function orgView(world: OrgWorld, orgId: string): OrgWorld {
    const teams = orgTeams(world, orgId);
    const teamIds = new Set(teams.map((t) => t.id));
    return {
        ...world, orgs: world.orgs.filter((o) => o.id === orgId), people: orgPeople(world, orgId), teams,
        memberships: world.memberships.filter((m) => teamIds.has(m.teamId)), orgMembers: world.orgMembers.filter((m) => m.orgId === orgId),
    };
}

// The person's personal memory space in an org (see the top of this file for the first org's names).
export function personalSpace(world: OrgWorld, orgId: string, personId: string): Scope {
    return orgId === world.orgs[0].id ? `personal:${personId}` : `personal:${personId}@${orgId}`;
}

// The org a memory space belongs to, and the person of a personal space.
export function spaceOwner(world: OrgWorld, scope: string): { orgId: string; personId: string | null } {
    const personal = /^personal:([^@~]+)(?:@([^~]+))?/.exec(scope);
    if (personal) return { orgId: personal[2] ?? world.orgs[0].id, personId: personal[1] };
    const team = world.teams.find((t) => scope.startsWith(`team:${t.id}`) && /^(~|$)/.test(scope.slice(`team:${t.id}`.length)));
    return { orgId: team?.orgId ?? world.orgs[0].id, personId: null };
}

// Every memory space of an org: each member's personal space and each team's.
export function orgSpaces(world: OrgWorld, orgId: string): Scope[] {
    return [
        ...orgPeople(world, orgId).map((p) => personalSpace(world, orgId, p.id)),
        ...orgTeams(world, orgId).map((t) => `team:${t.id}` as Scope),
    ];
}
