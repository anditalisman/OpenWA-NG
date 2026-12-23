/**
 * Functions Puppeteer ships into the WhatsApp Web page for the group operations that need a job outside the main
 * bundle. Each is self-contained, since only its source travels.
 */

/**
 * The loadable that holds WhatsApp Web's invite jobs. `WAWebGroupInviteJob` (reset and join) and
 * `WAWebMexFetchGroupInviteCodeJob` (read the code) are not in the main bundle: the page defines them when
 * `requireBundle()` of this loadable settles, which it does the first time the invite link drawer opens.
 */
export const INVITE_BUNDLE = 'WAWebGroupInviteLinkDrawerLoadable';

/**
 * The loadable that holds WhatsApp Web's group creation job. `WAWebGroupCreateJob` is not in the main bundle either: the
 * page defines it when `requireBundle()` of this loadable settles, which it does when the New group screen opens.
 */
export const NEW_GROUP_BUNDLE = 'WAWebNewGroupFlowLoadable';

/** How long the page may take to load a lazy bundle (about a second on the live build) before the load is given up. */
export const BUNDLE_LOAD_MS = 10_000;

/** What became of a lazy bundle's load: it settled, the build has no such loadable, or the load did not come through. */
export type BundleLoad = 'loaded' | 'absent' | 'failed';

/**
 * Whether the page defines the job that creates a group. From a page.evaluate Meta's `require` answers `undefined` for a
 * module the page has not defined, and throws only inside a guard or before the page's error setup has run, so the
 * lookup tests the answer and guards the throw; a document with no `require` at all is a page that is reloading, and
 * that failure is let through. Self-contained, since Puppeteer ships it to the page as source.
 */
export function hasGroupCreateJobInPage(): boolean {
  const w = window as unknown as { require: (m: string) => unknown };
  let job: { createGroup?: unknown } | undefined;
  try {
    job = w.require('WAWebGroupCreateJob') as typeof job;
  } catch (err) {
    if (typeof w.require !== 'function') throw err;
  }
  return typeof job?.createGroup === 'function';
}

/**
 * Load a lazy WhatsApp Web bundle IN-PAGE, and answer what became of it. A page that nobody opened the invite link
 * drawer on has not defined the invite jobs, and from a page.evaluate Meta's `require` answers `undefined` for a module
 * the page has not defined, so such a page read as a build without the jobs and the invite routes answered 501. Only
 * `'absent'` says something of the build: it has no such loadable. A load that rejects or throws, one still pending
 * after `timeoutMs`, and a document with no `require` (a page that is reloading) answer `'failed'`, which says nothing
 * of the build and may come through on the next call. Never throws. Self-contained, since Puppeteer ships it to the
 * page as source.
 */
export async function loadBundleInPage(loadable: string, timeoutMs: number): Promise<BundleLoad> {
  const w = window as unknown as { require?: (m: string) => unknown };
  if (typeof w.require !== 'function') return 'failed';
  let loader: { requireBundle?: () => unknown } | undefined;
  try {
    loader = w.require(loadable) as typeof loader;
  } catch {
    // Meta's `require` throws for a module the page has not defined only inside a guard: this page has no such loadable.
    return 'absent';
  }
  if (typeof loader?.requireBundle !== 'function') return 'absent';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'failed'>(resolve => {
    timer = setTimeout(() => resolve('failed'), timeoutMs);
  });
  try {
    return await Promise.race([Promise.resolve(loader.requireBundle()).then(() => 'loaded' as const), late]);
  } catch {
    return 'failed';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * GroupChat.revokeInvite, run IN-PAGE with the refusal handling its siblings already have. Upstream's
 * getInviteCode and the admin-only setters catch WA Web's `ServerStatusCodeError` (a non-admin
 * refusal) and resolve nothing; revokeInvite alone lets it reject, so a refusal reached the caller as
 * an opaque 500. Outside the page the error's name is no longer reliable (Puppeteer rebuilds it from
 * the page's constructor name), so the check has to happen here.
 *
 * The job that resets the code has moved between WhatsApp Web builds: `WAWebGroupInviteJob` exports it on the build
 * the gateway selects today and `WAWebGroupQueryJob` did before, and both take the same wid and resolve the same
 * `{code}`. From a page.evaluate Meta's `require` answers `undefined` for a module the page has not defined, and throws
 * only inside a guard or before the page's error setup has run, so each lookup tests the answer and guards the throw; a
 * document with no `require` at all is a page that is reloading, not a build without the job, and that failure is let
 * through. A build with neither, or without the factory that builds the id they take (`WAWebWidFactory`), answers
 * `'missing'` before anything was asked of WhatsApp. Otherwise it answers the status WhatsApp gave, with the new code on a
 * 2xx: a rate limit or a server error removed nothing and is no refusal.
 */
export async function revokeInviteInPage(chatId: string): Promise<{ status: number; code?: string } | 'missing'> {
  type ResetJob = { resetGroupInviteCode: (wid: unknown) => Promise<{ code?: string } | undefined> };
  const w = window as unknown as { require: (m: string) => unknown };
  const find = <T>(name: string): T | undefined => {
    try {
      return w.require(name) as T | undefined;
    } catch (err) {
      if (typeof w.require !== 'function') throw err;
      return undefined;
    }
  };
  let job: ResetJob | undefined;
  for (const name of ['WAWebGroupInviteJob', 'WAWebGroupQueryJob']) {
    const found = find<Partial<ResetJob>>(name);
    if (typeof found?.resetGroupInviteCode === 'function') {
      job = found as ResetJob;
      break;
    }
  }
  const wids = find<{ createWid?: (id: string) => unknown }>('WAWebWidFactory');
  if (!job || typeof wids?.createWid !== 'function') return 'missing';
  try {
    const res = await job.resetGroupInviteCode(wids.createWid(chatId));
    return { status: 200, code: res?.code };
  } catch (err) {
    const refusal = err as { name?: unknown; status?: unknown } | undefined;
    if (refusal?.name === 'ServerStatusCodeError') {
      return { status: typeof refusal.status === 'number' ? refusal.status : 403 };
    }
    throw err;
  }
}

/**
 * GroupChat.getInviteCode, run IN-PAGE with the status mapping the revoke has. The library reads every rejection named
 * `ServerStatusCodeError` as "no code", which the adapter read as missing admin rights: a rate limit or a server error,
 * which only means the same request may pass later, was a 403, and a refusal of the Mex class
 * (`MexServerStatusCodeError`, which carries a status too) was a bare 500. This answers the status WhatsApp gave, with
 * the code on a 2xx. A build with no job to read the code answers `'missing'` before anything was asked, and the caller
 * runs the library's own call as it always did (see {@link NO_INVITE_JOB_ERRORS}). A document with no `require` at all
 * is a page that is reloading, not a build without the job, and that failure is let through. The plain error the job
 * throws when WhatsApp gave no code is answered as no code; any other rejection is rethrown.
 */
export async function readInviteCodeInPage(chatId: string): Promise<{ status: number; code?: string } | 'missing'> {
  type CodeJob = { fetchMexGroupInviteCode: (id: string) => Promise<{ code?: string } | string | undefined> };
  const w = window as unknown as { require: (m: string) => unknown };
  let job: Partial<CodeJob> | undefined;
  try {
    job = w.require('WAWebMexFetchGroupInviteCodeJob') as Partial<CodeJob> | undefined;
  } catch (err) {
    if (typeof w.require !== 'function') throw err;
  }
  if (typeof job?.fetchMexGroupInviteCode !== 'function') return 'missing';
  try {
    const res = await job.fetchMexGroupInviteCode(chatId);
    return { status: 200, code: typeof res === 'string' ? res : res?.code };
  } catch (err) {
    const refusal = err as { name?: unknown; status?: unknown; message?: unknown } | undefined;
    if (typeof refusal?.name === 'string' && refusal.name.endsWith('ServerStatusCodeError')) {
      return { status: typeof refusal.status === 'number' ? refusal.status : 403 };
    }
    // When WhatsApp answers with no code the job throws a plain error with no status: the same answer as a job that
    // resolves none, which the caller turns into the no-code refusal.
    if (typeof refusal?.message === 'string' && /\[MEX\]\[GROUP\][^\n]*invite code is null/.test(refusal.message)) {
      return { status: 200 };
    }
    throw err;
  }
}

/**
 * The join of the library's own `acceptInvite`, run IN-PAGE: `joinGroupViaInvite` of `WAWebGroupInviteJob`, called with
 * the invite code alone, as the library calls it, and read the way the library reads it (`res.gid._serialized ||
 * res.gid.$1`). The library does not look the job up, so on a build that has none it died in the page with a TypeError,
 * which the adapter read as a refused invite: the caller was told a valid link was bad. A build with no such job answers
 * `'missing'` before anything was asked of WhatsApp. A document with no `require` at all is a page that is reloading, not
 * a build without the job, and that failure is let through.
 *
 * The job answers a group that lets an admin approve new members with a membership request instead of a join, which
 * its response parser reads as an unexpected response (`UnexpectedJoinGroupViaInviteResponse`, with
 * `membershipApprovalMode` true when the response held the request): the invite was accepted as a request, and the
 * account has not joined. Puppeteer hands a page error over without its properties, so that is told apart here.
 *
 * A refusal, a rate limit, a timeout and a server error reject `ServerStatusCodeError(status)`, which Puppeteer hands over
 * without its status as well, so the status is answered here, as the invite code read answers it (a status-less error
 * as 403). Any other rejection is rethrown.
 */
export async function joinInviteInPage(
  inviteCode: string,
): Promise<{ gid?: string; requested?: true; status?: number } | 'missing'> {
  type Wid = { _serialized?: string; $1?: string };
  type JoinJob = { joinGroupViaInvite: (code: string) => Promise<{ gid?: Wid } | undefined> };
  const w = window as unknown as { require: (m: string) => unknown };
  let job: Partial<JoinJob> | undefined;
  try {
    job = w.require('WAWebGroupInviteJob') as Partial<JoinJob> | undefined;
  } catch (err) {
    if (typeof w.require !== 'function') throw err;
  }
  if (typeof job?.joinGroupViaInvite !== 'function') return 'missing';
  try {
    const res = await job.joinGroupViaInvite(inviteCode);
    return { gid: res?.gid?._serialized || res?.gid?.$1 };
  } catch (err) {
    const failure = err as { name?: unknown; membershipApprovalMode?: unknown; status?: unknown } | undefined;
    if (failure?.name === 'UnexpectedJoinGroupViaInviteResponse' && failure.membershipApprovalMode === true) {
      return { requested: true };
    }
    if (typeof failure?.name === 'string' && failure.name.endsWith('ServerStatusCodeError')) {
      return { status: typeof failure.status === 'number' ? failure.status : 403 };
    }
    throw err;
  }
}
