// SDK installation-scoped CAS adapter. No global storage and no external IO.
// Inject the SDK client from a verified, authorized Devvit server context.
import { RedisKeyScope } from '@devvit/redis';
import type { redis } from '@devvit/web/server';
import { wakeKeyPattern, type AtomicStore } from './wake-state.js';
import { budgetKeyPattern } from './read-budget.js';

// The pinned SDK's runtime client exposes scope; its public interface omits it.
// Refuse unknown scope on a future SDK rather than defaulting to global.
type InstalledRedis = Pick<typeof redis, 'get' | 'watch'> & { readonly scope?: unknown };

export type StorageBinding = Readonly<{ installationKey: string; subredditId: string }>;
export class DevvitCAS implements AtomicStore {
  #keys: ReadonlySet<string>;
  constructor(
    private readonly client: InstalledRedis,
    binding: StorageBinding,
  ) {
    if (client.scope !== RedisKeyScope.INSTALLATION) throw new Error('installation Redis required');
    if (
      !binding ||
      typeof binding.installationKey !== 'string' ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(binding.installationKey) ||
      typeof binding.subredditId !== 'string' ||
      !/^t5_[a-z0-9]{1,120}$/.test(binding.subredditId)
    ) {
      throw new Error('invalid relay storage scope');
    }
    const suffix = binding.installationKey + ':' + binding.subredditId;
    this.#keys = new Set([
      'relay-devvit:wake:v1:' + suffix + ':queue',
      'relay-devvit:wake:v1:' + suffix + ':modmail',
      'relay-devvit:budget:v1:' + suffix,
    ]);
  }
  #check(key: string) {
    if (
      this.client.scope !== RedisKeyScope.INSTALLATION ||
      !this.#keys.has(key) ||
      !(wakeKeyPattern.test(key) || budgetKeyPattern.test(key))
    ) {
      throw new Error('invalid relay storage scope');
    }
  }
  async read(key: string): Promise<string | undefined> {
    this.#check(key);
    const value = await this.client.get(key);
    // Older SDK paths may represent missing keys with null.
    return value == null ? undefined : value;
  }
  async compareAndSwap(
    key: string,
    expected: string | undefined,
    next: string,
  ): Promise<'committed' | 'conflict'> {
    this.#check(key);
    if (typeof next !== 'string' || next.length > 1500) throw new Error('invalid relay value');
    const tx = await this.client.watch(key);
    let finished = false;
    let primaryFailure = false;
    try {
      // Pinned SDK TxClient.get queues a command and returns the transaction
      // object, not a value. Read with the same installation client after WATCH.
      const live = await this.read(key);
      if (live !== expected) return 'conflict';
      await tx.multi();
      await tx.set(key, next);
      const reply: unknown = await tx.exec();
      finished = true;
      // A single SET must be positively acknowledged. The current SDK
      // transforms protocol results to an array; a WATCH abort can be empty.
      if (Array.isArray(reply) && reply.length === 1 && reply[0] === 'OK') return 'committed';
      if (reply === null || (Array.isArray(reply) && reply.length === 0)) return 'conflict';
      // Do not assume [null], unknown shapes or a lost acknowledgement mean a
      // commit definitely failed. Never return a claim or retry a write here.
      throw new Error('wake storage result uncertain');
    } catch (error) {
      primaryFailure = true;
      throw error;
    } finally {
      if (!finished) {
        // Release a watched transaction on every early exit/error; discard
        // might itself fail if EXEC committed before an acknowledgement loss.
        try {
          await tx.discard();
        } catch {
          // Do not retry a known conflict if the watched transaction could not
          // be released; an original failure is already treated as uncertain.
          if (!primaryFailure) throw new Error('wake storage release uncertain');
        }
      }
    }
  }
}
