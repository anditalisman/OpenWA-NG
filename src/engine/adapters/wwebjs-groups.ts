import { BadRequestException } from '@nestjs/common';
import { type Client } from 'whatsapp-web.js';
import {
  Group,
  GroupInfo,
  GroupJoinInfo,
  GroupMemberAddMode,
  GroupMembershipRequest,
  GroupMembershipRequestMethod,
  MediaInput,
  GroupParticipant,
  ParticipantOperationResult,
} from '../interfaces/whatsapp-engine.interface';
import { GroupChat, GroupMetadataRaw, SerializedWid, readWid } from '../types/whatsapp-web-js.types';
import { toParticipantWid } from '../identity/wa-id';
import { EngineRefusedError } from '../../common/errors/engine-refused.error';
import { EngineTransportError } from '../../common/errors/engine-transport.error';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { GroupNotFoundError } from '../../common/errors/group-not-found.error';
import { InvalidInviteCodeError } from '../../common/errors/invalid-invite-code.error';
import { toMessageMedia } from './wwebjs-messaging';
import { type WwebjsEngineHost } from './wwebjs-host';
import {
  BUNDLE_LOAD_MS,
  INVITE_BUNDLE,
  NEW_GROUP_BUNDLE,
  hasGroupCreateJobInPage,
  joinInviteInPage,
  loadBundleInPage,
  readInviteCodeInPage,
  revokeInviteInPage,
} from './wwebjs-group-page';

/** The page handle the in-page group functions run on. */
interface EvaluatePage {
  evaluate<A extends unknown[], R>(fn: (...args: A) => R | Promise<R>, ...args: A): Promise<R>;
}

/** Statuses that say "not now" rather than "no": nothing was applied and the same request may pass later. */
function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 423 || status === 429 || status >= 500;
}

/**
 * Extracts the JID of the parent community a group is linked to, if any.
 * The field name has varied across whatsapp-web.js/WA Web versions, so
 * known candidates are checked in order.
 */
export function extractLinkedParentJID(groupMetadata?: GroupMetadataRaw): string | null {
  const candidate =
    groupMetadata?.parentGroup ?? groupMetadata?.linkedParentGroup ?? groupMetadata?.linkedParent ?? null;

  if (!candidate) {
    return null;
  }

  return readWid(candidate) ?? null;
}

/**
 * Group-domain operations extracted from WhatsAppWebJsAdapter. The adapter keeps the public
 * methods as thin forwarders and injects the shared host surface (./wwebjs-host) via closures,
 * so the delegate never touches lifecycle state directly.
 */
/**
 * Normalise whatsapp-web.js's member-add-mode to the neutral vocabulary.
 *
 * Deliberately handles both encodings. The WA Web group model — and GroupChat.setAddMembersAdminsOnly
 * when it writes back (GroupChat.js:476) — use WhatsApp's `'admin_add'`/`'all_member_add'` strings,
 * but index.d.ts:890 declares the field `boolean` with `true` meaning "only admins", the OPPOSITE
 * sense to Baileys' boolean. Reading it as a plain boolean would therefore be wrong on both engines
 * for different reasons, so each shape is decoded explicitly and anything unrecognised is reported
 * as unknown rather than guessed.
 */
export function normalizeWwebjsMemberAddMode(raw: string | boolean | undefined): GroupMemberAddMode | undefined {
  if (raw === 'admin_add') return 'admins';
  if (raw === 'all_member_add') return 'all';
  // The documented (but not observed) boolean form: true = only admins may add.
  if (raw === true) return 'admins';
  if (raw === false) return 'all';
  return undefined;
}

/**
 * Normalise whatsapp-web.js's PascalCase request-method token to the neutral vocabulary.
 * Unrecognised tokens (a future WA Web build) are reported as unknown rather than guessed.
 */
export function normalizeWwebjsRequestMethod(raw: string | undefined): GroupMembershipRequestMethod | undefined {
  if (raw === 'InviteLink') return 'invite_link';
  if (raw === 'NonAdminAdd') return 'non_admin_add';
  if (raw === 'LinkedGroupJoin') return 'linked_group_join';
  return undefined;
}

export class WwebjsGroups {
  constructor(private readonly host: WwebjsEngineHost) {}

  /** Post-ensureReady client handle. */
  private client(): Client {
    return this.host.getClient();
  }

  async getGroups(): Promise<Group[]> {
    this.host.ensureReady();
    try {
      const client = this.client();
      const chats = await client.getChats();

      // Filter only group chats
      const groups = chats.filter(chat => chat.isGroup);

      // List path: read linkedParentJID synchronously from whatever metadata getChats()
      // already loaded. We deliberately do NOT fall back to getChatById per group here —
      // that would be an N+1 round-trip across every group on every list call. Groups
      // whose metadata isn't loaded report null; the single-group endpoint (getGroupInfo,
      // which loads full metadata via getChatById) is the authoritative source.
      return groups.map(g => {
        const groupChat = g as unknown as GroupChat;
        return {
          id: g.id._serialized,
          name: g.name,
          participantsCount: groupChat.participants?.length,
          isAdmin: groupChat.participants?.some(
            p => p.isAdmin && readWid(p.id) !== undefined && readWid(p.id) === readWid(client.info?.wid),
          ),
          linkedParentJID: extractLinkedParentJID(groupChat.groupMetadata),
        };
      });
    } catch (error) {
      this.host.reportIfPageTransportError(error, 'getGroups');
      throw error;
    }
  }

  async getGroupInfo(groupId: string): Promise<GroupInfo | null> {
    this.host.ensureReady();
    try {
      const chat = await this.client().getChatById(groupId);
      if (!chat.isGroup) {
        return null;
      }
      const groupChat = chat as unknown as GroupChat;
      // Raw page-context Wids: read both property names, and DROP a participant whose id is
      // unreadable rather than emitting the literal string "undefined" as an addressable id.
      const participants: GroupParticipant[] = (groupChat.participants || [])
        .filter(p => readWid(p.id) !== undefined)
        .map(p => ({
          id: readWid(p.id)!,
          number: String(p.id.user),
          name: p.name ? String(p.name) : undefined,
          isAdmin: Boolean(p.isAdmin),
          isSuperAdmin: Boolean(p.isSuperAdmin),
        }));

      return {
        id: chat.id._serialized,
        name: chat.name,
        description: groupChat.description ? String(groupChat.description) : undefined,
        owner: readWid(groupChat.owner),
        createdAt: groupChat.createdAt,
        participants,
        isReadOnly: Boolean(groupChat.isReadOnly),
        isAnnounce: Boolean(groupChat.isAnnounce),
        announce: groupChat.groupMetadata?.announce,
        locked: groupChat.groupMetadata?.restrict,
        ephemeralSeconds: groupChat.groupMetadata?.ephemeralDuration,
        memberAddMode: normalizeWwebjsMemberAddMode(groupChat.groupMetadata?.memberAddMode),
        linkedParentJID: extractLinkedParentJID(groupChat.groupMetadata),
      };
    } catch (error) {
      // A dead page and a genuinely-missing group both land in this catch; only the second may
      // become null (→ service 404). A transport death surfaced as "group not found" sends
      // operators debugging the wrong layer — report it and answer 503 instead.
      if (this.host.isPageTransportError(error)) {
        this.host.reportIfPageTransportError(error, 'getGroupInfo');
        throw new EngineTransportError(`Transport died while reading group ${groupId}`);
      }
      this.host.logger.warn(`Failed to get group: ${groupId}`, { error: String(error) });
      return null;
    }
  }

  /**
   * `Client.createGroup` on a page that has the job, without its invitation branch (#2186). On current WhatsApp Web
   * builds `WAWebGroupCreateJob` is defined only once the New group screen's bundle has loaded, and without it the
   * library resolves the string `CreateGroupError: ...`, so {@link ensureGroupCreateJob} loads that bundle first. And
   * for a participant whose privacy refuses the add (403) the library sends a private invitation through `Chat.find`,
   * whose `findImpl` those builds lack (`TypeError: this.findImpl is not a function`), after the group already exists.
   * `autoSendInviteV4: false` skips that branch: such a participant is left out and not invited, as on Baileys.
   *
   * The create does not converge when repeated, so a dead page or a timeout keeps its raw error instead of the
   * retryable 503: the group may exist. The count is of the members WhatsApp added, the account included.
   */
  async createGroup(name: string, participants: string[]): Promise<Group> {
    this.host.ensureReady();
    const participantIds = participants.map(toParticipantWid);
    await this.ensureGroupCreateJob();
    let result: Awaited<ReturnType<Client['createGroup']>>;
    try {
      result = await this.client().createGroup(name, participantIds, { autoSendInviteV4: false });
    } catch (error) {
      this.host.reportIfPageTransportError(error, 'createGroup');
      throw error;
    }
    if (typeof result === 'string') {
      throw new Error(result);
    }
    // A group id is not ack-safe the way a message id is: any placeholder would be handed back as a real, addressable
    // group, so an unreadable one fails instead.
    const groupId = readWid(result?.gid);
    if (!groupId) {
      throw new Error('the group was created but its id could not be read');
    }
    const outcomes = result.participants ? Object.values(result.participants) : undefined;
    const added = outcomes?.filter(outcome => outcome?.statusCode === 200).length;
    this.host.logger.log(`Created group ${groupId}`);
    return { id: groupId, name, participantsCount: added, isAdmin: true };
  }

  /**
   * Make sure the page defines the group creation job, loading the New group screen's bundle when it does not.
   * Nothing is asked of WhatsApp here, so every failure is safe to retry (503) except a build without the job (501).
   */
  private async ensureGroupCreateJob(): Promise<void> {
    const outcome = await this.beforeAsking('createGroup', async () => {
      const page = this.page();
      if (await page.evaluate(hasGroupCreateJobInPage)) return 'ready';
      const load = await page.evaluate(loadBundleInPage, NEW_GROUP_BUNDLE, BUNDLE_LOAD_MS);
      if (load === 'failed') return 'unloaded';
      return load === 'loaded' && (await page.evaluate(hasGroupCreateJobInPage)) ? 'ready' : 'missing';
    });
    if (outcome === 'unloaded') throw this.bundleNotLoaded('new group');
    // A page that reloaded meanwhile finds no job either, and that is the not-ready 409.
    if (outcome === 'missing') {
      this.host.ensureReady();
      throw new EngineNotSupportedError('createGroup(no create job on this build)');
    }
  }

  private page(): EvaluatePage {
    return (this.client() as unknown as { pupPage: EvaluatePage }).pupPage;
  }

  /**
   * Run a page step whose failure proves nothing was applied on WhatsApp: a dead page, or a document that is still
   * reloading and has no `require` yet, is the retryable 503 instead of an opaque 500.
   */
  private async beforeAsking<T>(context: string, op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch (error) {
      if (this.host.isPageTransportError(error)) {
        this.host.reportIfPageTransportError(error, context);
        throw new EngineTransportError(`Transport died during ${context}`);
      }
      if (/require is not a function/i.test(String(error))) {
        throw new EngineTransportError(`WhatsApp Web is reloading its page; ${context} was not attempted`);
      }
      throw error;
    }
  }

  /**
   * One in-page run of an invite job, run again once when the page had none and then loaded the bundle that defines
   * them (see {@link loadBundleInPage}). A run that answers `'missing'` asked nothing of WhatsApp, so the second cannot
   * apply anything twice. A bundle that does not load says nothing of the build, so it answers `'unloaded'`: a value
   * and not a throw, since join's catch-all would read a throw from here as a refused invite.
   */
  private async withInviteBundle<R>(
    run: (page: EvaluatePage) => Promise<R | 'missing'>,
  ): Promise<R | 'missing' | 'unloaded'> {
    const page = this.page();
    const answer = await run(page);
    if (answer !== 'missing') return answer;
    const load = await page.evaluate(loadBundleInPage, INVITE_BUNDLE, BUNDLE_LOAD_MS);
    if (load === 'failed') return 'unloaded';
    return load === 'loaded' ? run(page) : answer;
  }

  /** A lazy bundle that did not load: nothing was asked of WhatsApp and the next call may load it. */
  private bundleNotLoaded(bundle: 'invite link' | 'new group'): Error {
    // A page that reloaded meanwhile is still booting, which ensureReady answers as the not-ready 409.
    this.host.ensureReady();
    return new EngineTransportError(`WhatsApp Web did not load the ${bundle} bundle`);
  }

  async addParticipants(groupId: string, participants: string[]): Promise<ParticipantOperationResult[]> {
    const chat = await this.requireGroupChat(groupId);
    const participantIds = participants.map(toParticipantWid);
    const raw = await chat.addParticipants(participantIds);
    // whatsapp-web.js reports a batch-level refusal (no admin rights, empty group) by RESOLVING a
    // plain reason string (GroupChat.js:106-107,128-130) instead of throwing — surface it as a
    // refusal, not a success.
    if (typeof raw === 'string') {
      throw new EngineRefusedError(raw);
    }
    // Per-participant outcome: code 200 = added; 403 invite-only / 404 not registered / 408
    // recently left / 409 already a member / 419 group full (GroupChat.js:102-116).
    const results: ParticipantOperationResult[] = Object.entries(raw ?? {}).map(([id, r]) => {
      // A 403 with isInviteV4Sent is not a failure: wwebjs already delivered the private group
      // invite (GroupChat.js:203-240). Report it as success-with-invite — otherwise an all-invite
      // batch throws "failed for all" (HTTP 403) even though every participant was reached.
      const inviteSent = r.code === 403 && r.isInviteV4Sent === true;
      return {
        id,
        success: r.code === 200 || inviteSent,
        status: r.code,
        message: inviteSent
          ? 'the participant can only be added by private invitation — invite sent'
          : r.message || undefined,
      };
    });
    return this.assertParticipantResults('addParticipants', groupId, results);
  }

  async removeParticipants(groupId: string, participants: string[]): Promise<ParticipantOperationResult[]> {
    return this.runStatusOnlyParticipantOp('removeParticipants', groupId, participants);
  }

  async promoteParticipants(groupId: string, participants: string[]): Promise<ParticipantOperationResult[]> {
    return this.runStatusOnlyParticipantOp('promoteParticipants', groupId, participants);
  }

  async demoteParticipants(groupId: string, participants: string[]): Promise<ParticipantOperationResult[]> {
    return this.runStatusOnlyParticipantOp('demoteParticipants', groupId, participants);
  }

  /**
   * whatsapp-web.js resolves each requested id against the group's OWN participant collection and
   * silently drops what it cannot find (GroupChat.js:289), then resolves `{status: 200}` for the
   * whole batch. Reporting that as one success per requested participant claimed removals WhatsApp
   * never performed, and an all-dropped batch reached a request builder that asserts at least one
   * child — surfacing as an unnamed `500` (#1220).
   *
   * `scripts/patch-wwebjs-participant-arity.js` makes the page report `matched`, one boolean per
   * requested id, and skip the call when nothing resolved. An absent or wrong-length `matched` means
   * the installed tree is unpatched: keep the previous batch-confirmed shape rather than invent an
   * outcome, mirroring the `eventsAttached` marker convention from the ready-sync patcher. A batch
   * where nothing matched is a refusal of the operation itself (HTTP 403) via
   * {@link assertParticipantResults}.
   */
  private async runStatusOnlyParticipantOp(
    op: 'removeParticipants' | 'promoteParticipants' | 'demoteParticipants',
    groupId: string,
    participants: string[],
  ): Promise<ParticipantOperationResult[]> {
    const chat = await this.requireGroupChat(groupId);
    const participantIds = participants.map(toParticipantWid);
    const res = await this.runParticipantBatch(op, groupId, chat, participantIds);
    if (res?.status !== 200) {
      throw new EngineRefusedError(`${op} refused for group ${groupId} (status ${res?.status ?? 'unknown'})`);
    }
    const matched = Array.isArray(res.matched) && res.matched.length === participantIds.length ? res.matched : null;
    const results = participantIds.map((id, i) => {
      const resolved = matched ? matched[i] === true : true;
      return {
        id,
        success: resolved,
        status: resolved ? 200 : 404,
        message: resolved
          ? 'confirmed with the batch — wwebjs reports no per-participant outcome'
          : 'not a member of this group — WhatsApp was not asked to act on this participant',
      };
    });
    return this.assertParticipantResults(op, groupId, results);
  }

  /**
   * An unpatched tree hands the WA Web request builder an empty participant list when nothing
   * resolved, and its repeated-field arity assertion rejects. Classify ONLY that: anything else — a
   * closed target, a dead transport — must keep its own identity rather than be sold to the caller
   * as a permissions problem, the same rule the Baileys adapter states for its empty-results guard.
   */
  private async runParticipantBatch(
    op: 'removeParticipants' | 'promoteParticipants' | 'demoteParticipants',
    groupId: string,
    chat: GroupChat,
    participantIds: string[],
  ): Promise<{ status?: number; matched?: unknown }> {
    try {
      return await chat[op](participantIds);
    } catch (error) {
      if (/expected at least 1 children/.test((error as Error)?.message ?? '')) {
        throw new EngineRefusedError(`${op}: none of the requested participants is a member of group ${groupId}`);
      }
      throw error;
    }
  }

  /**
   * Shared gate for the membership writes: a result list with at least one success resolves as-is
   * (partial refusals stay visible per participant); a batch that failed for EVERY requested
   * participant is a refusal of the operation itself (HTTP 403), not a per-participant detail; and
   * an empty result is no evidence of success at all.
   */
  private assertParticipantResults(
    op: string,
    groupId: string,
    results: ParticipantOperationResult[],
  ): ParticipantOperationResult[] {
    if (results.length === 0) {
      throw new EngineRefusedError(`${op} returned no per-participant outcome for group ${groupId}`);
    }
    if (results.every(r => !r.success)) {
      const detail = results.map(r => `${r.id} (${r.status ?? '?'})`).join(', ');
      throw new EngineRefusedError(
        `${op} failed for all ${results.length} participant(s) in group ${groupId}: ${detail}`,
      );
    }
    return results;
  }

  async leaveGroup(groupId: string): Promise<void> {
    const chat = await this.requireGroupChat(groupId);
    await chat.leave();
  }

  async setGroupSubject(groupId: string, subject: string): Promise<void> {
    const chat = await this.requireGroupChat(groupId);
    // GroupChat.setSubject resolves false when WA Web rejects the change (e.g. the account lacks
    // admin rights; index.d.ts:1982) instead of throwing — surface the refusal, not a false success.
    const ok = await chat.setSubject(subject);
    if (!ok) {
      throw new EngineRefusedError(`Failed to set the subject for group ${groupId} — admin rights required`);
    }
  }

  async setGroupDescription(groupId: string, description: string): Promise<void> {
    const chat = await this.requireGroupChat(groupId);
    // Same discarded-boolean contract as setSubject (index.d.ts:1984).
    const ok = await chat.setDescription(description);
    if (!ok) {
      throw new EngineRefusedError(`Failed to set the description for group ${groupId} — admin rights required`);
    }
  }

  async getGroupInviteCode(groupId: string): Promise<string> {
    await this.requireGroupChat(groupId);
    const answer = await this.beforeAsking('getGroupInviteCode', () =>
      this.withInviteBundle(page => page.evaluate(readInviteCodeInPage, groupId)),
    );
    const inviteCode = this.settleInviteCode(answer, 'get', groupId);
    this.host.logger.log(`Got invite code for group ${groupId}`);
    return inviteCode;
  }

  async revokeGroupInviteCode(groupId: string): Promise<string> {
    await this.requireGroupChat(groupId);
    let answer: Awaited<ReturnType<typeof revokeInviteInPage>> | 'unloaded';
    try {
      answer = await this.withInviteBundle(page => page.evaluate(revokeInviteInPage, groupId));
    } catch (error) {
      // A page that died mid-call may already have rotated the code, so the raw error stays: a 503 would invite a
      // blind repeat.
      this.host.reportIfPageTransportError(error, 'revokeGroupInviteCode');
      throw error;
    }
    const newCode = this.settleInviteCode(answer, 'revoke', groupId);
    this.host.logger.log(`Revoked invite code for group ${groupId}, new code generated`);
    return newCode;
  }

  /**
   * The code of an invite read or revoke, or the failure its answer stands for. No code on a 2xx means the account is
   * not an admin of the group: String(undefined) would otherwise reach the caller as the link
   * "https://chat.whatsapp.com/undefined".
   */
  private settleInviteCode(
    answer: { status: number; code?: string } | 'missing' | 'unloaded',
    verb: 'get' | 'revoke',
    groupId: string,
  ): string {
    if (answer === 'unloaded') throw this.bundleNotLoaded('invite link');
    if (answer === 'missing') {
      this.host.ensureReady();
      throw verb === 'get'
        ? new EngineNotSupportedError('getGroupInviteCode(no invite code job on this build)')
        : new EngineNotSupportedError('revokeGroupInviteCode(no invite code job on this build)');
    }
    if (isRetryableStatus(answer.status)) {
      throw new EngineTransportError(
        `WhatsApp did not ${verb} the invite code for group ${groupId} (status ${answer.status}); retry after a pause`,
      );
    }
    if (!answer.code) {
      throw new EngineRefusedError(`Failed to ${verb} the invite code for group ${groupId} — admin rights required`);
    }
    return answer.code;
  }

  /**
   * Preview a group from its invite code.
   *
   * `Client.getInviteInfo` is typed `Promise<object>` and forwards whatever WA Web's
   * `queryGroupInvite` returns, so there is no contract to rely on — every field is read
   * defensively and omitted when absent rather than defaulted into something that reads as fact.
   * The one thing that IS required is an id: without it there is no group to describe, which means
   * the invite was refused (invalid, expired or revoked) rather than that a field is missing.
   */
  async getGroupJoinInfo(inviteCode: string): Promise<GroupJoinInfo> {
    this.host.ensureReady();
    type RawInviteInfo = {
      id?: { _serialized?: string; $1?: string } | string;
      subject?: string;
      desc?: string;
      owner?: { _serialized?: string; $1?: string } | string;
      creation?: number;
      size?: number;
      participants?: unknown[];
    } | null;
    // A refused invite (invalid, expired, revoked) rejects PAGE-SIDE inside WA Web's query job, and
    // Client.getInviteInfo bare-forwards that rejection — unmapped it escapes as an opaque 500 for
    // the endpoint's most common error input, which the route documents (and Baileys answers) as
    // 404. The sibling joinGroupViaInviteCode maps the same cause; this is the read half.
    let raw: RawInviteInfo;
    try {
      raw = await this.client().getInviteInfo(inviteCode);
    } catch (error) {
      // A dead page and a refused invite both land here; only the second is a 404. Folding a
      // transport death into "no such invite" sends operators debugging the wrong layer.
      if (this.host.isPageTransportError(error)) {
        this.host.reportIfPageTransportError(error, 'getGroupJoinInfo');
        throw new EngineTransportError(`Transport died while previewing invite ${inviteCode}`);
      }
      this.host.logger.debug('getInviteInfo rejected; treating the invite as not found', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw new GroupNotFoundError(inviteCode);
    }

    // Raw page-context Wids: read `$1` before concluding absence (#747, the WA Web minifier
    // rename) — without the fallback a renamed build turns every VALID invite into a false 404.
    const id = readWid(raw?.id);
    if (!id) {
      throw new GroupNotFoundError(inviteCode);
    }
    const owner = readWid(raw?.owner);
    // `size` is the disclosed count; a participants array is used only as a fallback for builds that
    // send one instead. Neither is synthesised when both are missing.
    const count = typeof raw?.size === 'number' ? raw.size : raw?.participants?.length;

    return {
      id,
      name: String(raw?.subject ?? ''),
      ...(raw?.desc ? { description: String(raw.desc) } : {}),
      ...(owner ? { owner } : {}),
      ...(typeof raw?.creation === 'number' ? { createdAt: raw.creation } : {}),
      ...(typeof count === 'number' ? { participantCount: count } : {}),
    };
  }

  async joinGroupViaInviteCode(inviteCode: string): Promise<string> {
    this.host.ensureReady();
    // The job answers a refused invite (invalid/expired/revoked) with a status, and otherwise resolves the joined
    // group's id, already the neutral `<id>@g.us` dialect. A gid-less result is the same client-facing outcome as a
    // refusal: no such invite (400, not a 500).
    let answer: Awaited<ReturnType<typeof joinInviteInPage>> | 'unloaded' | undefined;
    try {
      answer = await this.withInviteBundle(page => page.evaluate(joinInviteInPage, inviteCode));
    } catch (error) {
      // A refused invite and a broken page both land here, and only the first is the caller's
      // fault. A transport death must not be reported as "invalid invite" (400): report the death
      // to the liveness path and answer 503 so the caller can tell the layers apart.
      if (this.host.isPageTransportError(error)) {
        this.host.reportIfPageTransportError(error, 'joinGroupViaInviteCode');
        throw new EngineTransportError('Transport died while accepting the group invite');
      }
      this.host.logger.warn(`Failed to accept group invite: ${String(error)}`);
    }
    // Settled here and not in the try, whose catch-all reads a failure as a refused invite. Nothing was asked of
    // WhatsApp in either case, so the invite is not judged.
    if (answer === 'unloaded') throw this.bundleNotLoaded('invite link');
    if (answer === 'missing') {
      this.host.ensureReady();
      throw new EngineNotSupportedError('joinGroupViaInviteCode(no join job on this build)');
    }
    // The group has an admin approve new members: WhatsApp took the invite as a request to join, so the invite is good.
    if (answer?.requested) {
      throw new BadRequestException(
        'could not join the group: it needs an admin to approve new members, and a request to join was sent',
      );
    }
    if (answer?.status !== undefined && isRetryableStatus(answer.status)) {
      throw new EngineTransportError(
        `WhatsApp did not accept the group join (status ${answer.status}); retry after a pause`,
      );
    }
    const groupId = answer?.gid;
    if (!groupId) {
      throw new InvalidInviteCodeError();
    }
    this.host.logger.log(`Joined group ${groupId} via invite code`);
    return groupId;
  }

  /** Resolve a group chat or throw — the shared preamble of the group settings writes. */
  private async requireGroupChat(groupId: string): Promise<GroupChat> {
    this.host.ensureReady();
    const chat = await this.client().getChatById(groupId);
    // getChatById RESOLVES undefined for an unknown id (wwebjs does not throw): unknown id and a
    // non-group id are the same client-facing outcome — there is no such group (404, not a 500).
    if (!chat?.isGroup) {
      throw new GroupNotFoundError(groupId);
    }
    return chat as unknown as GroupChat;
  }

  // Set "only admins can send messages" (announce)
  async setGroupMessagesAdminsOnly(groupId: string, adminsOnly: boolean): Promise<void> {
    const groupChat = await this.requireGroupChat(groupId);
    // Resolves false instead of throwing when the account lacks admin rights (GroupChat.js:503) —
    // surface that as an error rather than a silent no-op.
    const ok = await groupChat.setMessagesAdminsOnly(adminsOnly);
    if (!ok) {
      throw new EngineRefusedError(
        `Failed to update the messages-admins-only setting for group ${groupId} — admin rights required`,
      );
    }
  }

  async setGroupPicture(groupId: string, media: MediaInput): Promise<void> {
    const groupChat = await this.requireGroupChat(groupId);
    // GroupChat.setPicture, NOT Client.setProfilePicture — the latter targets the own account.
    const ok = await groupChat.setPicture(await toMessageMedia(media));
    if (!ok) {
      throw new EngineRefusedError(`Failed to set the picture for group ${groupId} — admin rights required`);
    }
  }

  async deleteGroupPicture(groupId: string): Promise<void> {
    const groupChat = await this.requireGroupChat(groupId);
    const ok = await groupChat.deletePicture();
    if (!ok) {
      throw new EngineRefusedError(`Failed to delete the picture for group ${groupId} — admin rights required`);
    }
  }

  // Set who may add participants. NOT a groupSettingUpdate option on either engine — wwjs has its
  // own GroupChat setter, and it is inverted relative to our neutral vocabulary: adminsOnly=true
  // means mode 'admins'.
  async setGroupMemberAddMode(groupId: string, mode: GroupMemberAddMode): Promise<void> {
    const groupChat = await this.requireGroupChat(groupId);
    const ok = await groupChat.setAddMembersAdminsOnly(mode === 'admins');
    if (!ok) {
      throw new EngineRefusedError(
        `Failed to update the member-add-mode setting for group ${groupId} — admin rights required`,
      );
    }
  }

  // Set "only admins can edit group info" (locked/restrict)
  async setGroupInfoAdminsOnly(groupId: string, adminsOnly: boolean): Promise<void> {
    const groupChat = await this.requireGroupChat(groupId);
    const ok = await groupChat.setInfoAdminsOnly(adminsOnly);
    if (!ok) {
      throw new EngineRefusedError(
        `Failed to update the info-admins-only setting for group ${groupId} — admin rights required`,
      );
    }
  }

  // whatsapp-web.js 1.34.7 exposes no disappearing-messages setter (no Client/GroupChat symbol in
  // index.d.ts; only a create-time messageTimer option, Client.js:2371) — an honest 501, not a no-op.
  // eslint-disable-next-line @typescript-eslint/require-await, @typescript-eslint/no-unused-vars
  async setGroupEphemeral(_groupId: string, _durationSec: number): Promise<void> {
    this.host.ensureReady();
    throw new EngineNotSupportedError('setGroupEphemeral');
  }

  async getGroupMembershipRequests(groupId: string): Promise<GroupMembershipRequest[]> {
    // Resolved first, like every other group operation in this file. Without it an unknown id or a
    // non-group jid answered 200 with an empty list, which reads as "this group has no pending
    // requests" rather than "there is no such group"; Baileys answers the refusal.
    await this.requireGroupChat(groupId);
    try {
      const raw = await this.client().getGroupMembershipRequests(groupId);
      // Raw page-context store objects: wids can arrive as {_serialized} OR {$1} (the #747
      // minifier rename), so every id goes through readWid; a requester whose wid is unreadable
      // is dropped rather than reported as the literal "undefined".
      return (raw ?? []).flatMap(entry => {
        const e = entry as unknown as {
          id?: SerializedWid | string;
          addedBy?: SerializedWid | string;
          requestMethod?: string;
          t?: number;
        };
        const participantId = readWid(e.id);
        if (!participantId) {
          return [];
        }
        const addedById = readWid(e.addedBy);
        const method = normalizeWwebjsRequestMethod(e.requestMethod);
        return [
          {
            participantId,
            ...(addedById ? { addedById } : {}),
            ...(method ? { method } : {}),
            ...(typeof e.t === 'number' ? { requestedAt: e.t } : {}),
          },
        ];
      });
    } catch (error) {
      this.host.reportIfPageTransportError(error, 'getGroupMembershipRequests');
      throw error;
    }
  }

  approveGroupMembershipRequests(groupId: string, participants?: string[]): Promise<ParticipantOperationResult[]> {
    return this.runMembershipRequestAction('approveGroupMembershipRequests', groupId, participants);
  }

  rejectGroupMembershipRequests(groupId: string, participants?: string[]): Promise<ParticipantOperationResult[]> {
    return this.runMembershipRequestAction('rejectGroupMembershipRequests', groupId, participants);
  }

  /**
   * Shared body of the approve/reject writes. The upstream default sleep (a human-ish 250-500ms
   * pause between requesters) is restated explicitly so a wwebjs default change cannot silently
   * alter this gateway's pacing. The membership-write guards (assertParticipantResults) apply only
   * when the caller NAMED requesters: acting on "all pending" of an empty queue is a legitimate
   * no-op that resolves [], not a refusal.
   */
  private async runMembershipRequestAction(
    op: 'approveGroupMembershipRequests' | 'rejectGroupMembershipRequests',
    groupId: string,
    participants?: string[],
  ): Promise<ParticipantOperationResult[]> {
    this.host.ensureReady();
    const raw = await this.client()[op](groupId, {
      // Qualified like every other participant write in this file: the service blesses a bare phone
      // number, and the page maps requesterIds straight through `createWid` (Injected/Utils.js) —
      // which upstream itself never hands a bare number, appending '@c.us' first. Unqualified it
      // threw inside the minified bundle and the caller got an undiagnosable 500, while the same
      // input succeeded on Baileys. `null` still means every pending request.
      requesterIds: participants?.map(toParticipantWid) ?? null,
      sleep: [250, 500],
    });
    // {requesterId, error?, message} per requester; requesterId is a page-context value that can
    // arrive as a string or a wid object (both #747 spellings), so it goes through readWid too.
    // "No error field" is NOT sufficient for success: the page util's non-success RPC branch pushes
    // {requesterId, message: 'ServerStatusCodeError'} with no code at all (Injected/Utils.js:1637-1648).
    const results: ParticipantOperationResult[] = (raw ?? []).map(entry => {
      const e = entry as unknown as { requesterId?: SerializedWid | string | null; error?: number; message?: string };
      return {
        id: readWid(e.requesterId ?? undefined) ?? '',
        success: e.error === undefined && e.message !== 'ServerStatusCodeError',
        ...(e.error !== undefined ? { status: e.error } : {}),
        ...(e.message ? { message: e.message } : {}),
      };
    });
    if (!participants) {
      return results;
    }
    return this.assertParticipantResults(op, groupId, results);
  }
}
