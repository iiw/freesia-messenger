// Invitations to groups and recreating a group (draft "Invitations" and
// "Recreating a Group"): writing an `invite` into a direct chat, the
// invitations the user has not answered, joining on acceptance, and
// forwarding the invitation of a recreated group. Functions over a Chats.

import { unb64u, b64u } from './json.js';
import { boxKeys, replacesValue } from './crypto.js';
import { sameServer, serverId } from './keys.js';
import { ChatError } from './chats.js';
import { messagesOf } from './db.js';
import { MAX_SENDERS } from './groups.js';
import { pick, INVITE_ORDER, cutTitle, MAX_GROUP_TITLE } from './messages.js';

const DECLINED = 'declined';

/** Writes an `invite` for a group to a direct chat. */
export async function inviteToGroup(chats, groupId, contactChatId, extra = {}) {
  const g = chats.get(groupId);
  if (g.rec.kind !== 'group') throw new ChatError('notgroup');
  if (g.rec.state === 'deleted') throw new ChatError('deleted', 'the group was deleted');
  const d = chats.get(contactChatId);
  if (d.rec.kind !== 'direct') throw new ChatError('notdirect');
  chats.writable(d);
  // a replaced chat is no longer a contact: its key may have leaked
  // (draft "Replacing a Direct Chat")
  const r = b64u(replacesValue(d.secret));
  if ((chats.account?.entries() || []).some((e) => e.kind === 'direct' && e.replaces === r)) {
    throw new ChatError('replaced', 'the chat was replaced: invite through the chat that replaced it');
  }
  const title = chats.chatView(g).title;
  return chats.enqueue(d, 'invite', pick({
    secret: g.rec.secret, server: g.rec.server, title, replaces: extra.replaces, exclude: extra.exclude,
  }, INVITE_ORDER), { type: 'invite', text: title });
}

/**
 * Invitations received in direct chats that the user has not answered, one
 * per group: a group several contacts invited the user to is one entry,
 * with every invitation's id in `ids` and every inviting chat in `from`.
 * Whoever knows a group's key can send an invitation that names another
 * server, and a group joined there can never be joined at the right one: so
 * each server has its own entry, with `differs` set for the user to choose.
 * Its `id` (the one to accept) is an invitation that continues a group if
 * there is one, else the newest, whose title the entry shows.
 */
export async function pendingInvitations(chats) {
  const declined = new Set((await chats.db.kvGet(DECLINED)) || []);
  // the server time of the user's last own record in each group left: an
  // invitation to such a group is new only if it came after that record
  // (the user's `hello` or `leave`); an older one led to the join that the
  // user has since undone
  const ownAfter = async (secret) => {
    const g = [...chats.rt.values()].find((x) => x.rec.secret === secret);
    if (!g) return 0;
    if (g.rec.lastOwnTs === undefined) {
      // a record stored before chats kept lastOwnTs: read its history once
      let t = 0;
      for await (const m of messagesOf(chats.db, g.rec.id)) if (m.own && m.serverTs > t) t = m.serverTs;
      g.rec.lastOwnTs ??= t;
      await chats.save(g);
    }
    return g.rec.lastOwnTs;
  };
  const out = [];
  for (const rt of chats.rt.values()) {
    if (rt.rec.kind !== 'direct' || rt.rec.left) continue;
    // the contact is the first other `from` of the chat; an invitation by
    // a third participant (who knows the chat's key) is not the contact's
    // and is not offered; the chat shows it with its warning
    const contact = (rt.rec.peers || [])[0];
    // the invitations only, not the history: this runs each time the list is shown
    for (const m of await chats.db.msgOfType(rt.rec.id, 'invite')) {
      if (m.type !== 'invite' || !m.valid || m.own || !m.invite || m.from !== contact) continue;
      const id = rt.rec.id + ':' + m.seq;
      if (declined.has(id)) continue;
      const e = chats.account.entryBySecret(m.invite.secret);
      if (e && !e.left) continue; // joined already
      if (e && !sameServer(e.server, m.invite.server)) continue; // not where the user knows the group
      if (e && !(m.serverTs > await ownAfter(m.invite.secret))) continue; // answered before leaving
      const inv = {
        id, fromChat: { chatId: rt.rec.id, title: rt.rec.title }, title: m.invite.title, server: m.invite.server,
        rejoin: !!e, replaces: null, exclude: [], secret: m.invite.secret, ts: m.serverTs || 0,
      };
      if (m.invite.replaces) {
        const old = chats.rt.get(m.invite.replaces);
        if (old && old.rec.kind === 'group') {
          inv.replaces = { chatId: old.rec.id, title: chats.chatView(old).title };
          inv.exclude = (m.invite.exclude || []).map((f) => ({
            from: f, name: old.state.members.get(f)?.name ?? null,
            contacts: [...old.state.boundTo(f)].map((c) => chats.title(c)),
          }));
        }
      }
      out.push(inv);
    }
  }
  const byGroup = new Map();
  const servers = new Map(); // secret -> the servers named
  for (const inv of out) {
    const server = serverId(inv.server);
    const k = inv.secret + ' ' + server;
    if (!byGroup.has(k)) byGroup.set(k, []);
    byGroup.get(k).push(inv);
    servers.set(inv.secret, (servers.get(inv.secret) || new Set()).add(server));
  }
  return [...byGroup.values()].map((list) => {
    const main = list.reduce((a, b) => ((!!b.replaces - !!a.replaces || b.ts - a.ts) > 0 ? b : a));
    const from = [];
    for (const x of list) if (!from.some((f) => f.chatId === x.fromChat.chatId)) from.push(x.fromChat);
    const { secret, ts, ...rest } = main;
    return { ...rest, ids: list.map((x) => x.id), from, differs: servers.get(secret).size > 1 };
  });
}

async function invitation(chats, id) {
  const [chatId, seqText] = id.split(':');
  const m = await chats.db.msgGet(chatId, Number(seqText));
  if (!m || m.type !== 'invite' || !m.invite) throw new ChatError('noinvite', 'no such invitation');
  return m.invite;
}

/** Joins the group of an invitation; only ever on the user's acceptance. */
export async function acceptInvitation(chats, id) {
  const inv = await invitation(chats, id);
  // Stored with the group before the account lists it, and stored again
  // with every record of the group, so cut like its state: nobody can
  // exclude more members than a state holds. `continuing` until the old
  // group is closed (Chats.continueGroup), also after the app was closed
  // in between.
  const continues = inv.replaces ? { secret: inv.secret, server: inv.server, title: cutTitle(inv.title, MAX_GROUP_TITLE),
    replaces: inv.replaces, exclude: inv.exclude?.slice(0, MAX_SENDERS), continuing: true } : undefined;
  const r = await chats.join({ kind: 'group', secret: unb64u(inv.secret, 32), server: inv.server, title: inv.title, invitation: continues });
  if (continues) await chats.continueGroup(chats.get(r.chatId));
  chats.emit('chats-changed', {});
  return r;
}

/** Declines invitations: one id, or every id of a group's entry (`ids`). */
export async function declineInvitation(chats, id) {
  const declined = new Set((await chats.db.kvGet(DECLINED)) || []);
  for (const x of Array.isArray(id) ? id : [id]) declined.add(x);
  await chats.db.kvSet(DECLINED, [...declined]);
}

/**
 * The direct chats that confirm members of a group (GroupState `state`),
 * except those whose valid tags appeared on messages of an excluded sender.
 */
function remaining(state, excluded) {
  return state.confirmedContacts()
    .filter((c) => ![...(state.tagFroms.get(c) || [])].some((f) => excluded.has(f)));
}

/**
 * The direct chats in use now with the people of direct chats `ids`, each
 * once: a chat itself, or the chat that replaces it (draft "Replacing a
 * Direct Chat"), as often as it was replaced; none for a person whose
 * latest chat is hidden, deleted or not made yet.
 */
function reachable(chats, ids) {
  const entries = chats.account?.entries() || [];
  const next = new Map(entries.filter((e) => e.kind === 'direct' && e.replaces).map((e) => [e.replaces, e]));
  const live = new Set(chats.contacts().map((c) => c.id));
  const current = (id) => {
    const seen = new Set();
    for (let cur = id; ;) {
      const rt = chats.rt.get(cur);
      if (!rt || seen.has(cur)) return null;
      seen.add(cur);
      const e = next.get(b64u(replacesValue(rt.secret)));
      if (!e) return live.has(cur) && rt.rec.state !== 'deleted' && !rt.rec.pending ? cur : null;
      cur = boxKeys(e.secret).idText;
    }
  };
  return [...new Set(ids.map(current).filter(Boolean))];
}

/**
 * Contacts to whom the invitation of a recreated group can be forwarded:
 * the remaining members of the old group (see remaining()), through the
 * chats in use with them now (see reachable()), who have not joined the
 * new group yet.
 */
export function forwardTargets(chats, newGroupId) {
  const g = chats.get(newGroupId);
  const inv = g.rec.invitation;
  const old = inv?.replaces && chats.rt.get(inv.replaces);
  if (!old) return [];
  const joined = new Set(g.state.confirmedContacts());
  // the members found when the group was recreated; an older record has none
  const members = inv.members || remaining(old.state, new Set(inv.exclude || []));
  return chats.refs(reachable(chats, members).filter((c) => !joined.has(c)));
}

/** Forwards the invitation of a recreated group, unchanged, to contacts. */
export async function forwardInvitation(chats, newGroupId, contactIds) {
  const inv = chats.get(newGroupId).rec.invitation;
  if (!inv) throw new ChatError('noinvite');
  for (const c of contactIds) {
    await chats.enqueue(chats.get(c), 'invite', pick(inv, INVITE_ORDER), { type: 'invite', text: inv.title });
  }
}

/**
 * Recreates a group without some members (draft "Recreating a Group"):
 * creates a new group and invites every remaining member through the
 * direct chat in use with them now. exclude: `from` values of members not
 * invited.
 */
export async function recreateGroup(chats, oldGroupId, { exclude = [], title, stored } = {}) {
  const old = chats.get(oldGroupId);
  if (old.rec.kind !== 'group') throw new ChatError('notgroup');
  const ex = new Set(exclude);
  // members through any chat, replaced ones too: after a leak or a deleted
  // invite code the user's direct chats may be new, and their people are
  // reached through them (now, or later by forwarding)
  const members = remaining(await chats.confirmedThroughAnyChat(old), ex);
  const targets = reachable(chats, members);
  // Stored with the new group from its first record on: whatever stops the
  // app from here, the invitations go out once the group exists
  // (Chats.continueGroup), and the old group is closed.
  let created;
  const done = chats.createGroup(title || chats.chatView(old).title, {
    invitation: { replaces: oldGroupId, exclude: [...ex], members, invite: targets, continuing: true },
    stored: (id) => { created = id; stored?.(id); return chats.markContinued(oldGroupId, id); }, // at once: nothing new for the excluded
  });
  try {
    await done;
  } finally {
    // not if it is still waiting, or was cancelled meanwhile
    if (created && chats.rt.has(created) && !chats.get(created).rec.pending) await chats.continueGroup(chats.get(created));
  }
  return { chatId: created, invited: targets };
}
