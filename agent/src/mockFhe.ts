/**
 * Mock FHE layer for offline testing.
 *
 * This simulates the parts of the Zama Protocol the VeilDesk contracts
 * rely on, with the same privacy rules:
 *
 *  - Values live in a private vault keyed by opaque handles (random
 *    32-byte hex strings, like FHEVM ciphertext handles). Code outside
 *    this class only ever sees handles.
 *  - Homomorphic operations (gt / le / select / add / sub) are computed
 *    "by the coprocessor" — i.e. inside this class — and return NEW
 *    handles. Every new handle starts with an empty ACL, so callers must
 *    re-grant access (allow / makePubliclyDecryptable) exactly like the
 *    Solidity code calls FHE.allowThis after each operation.
 *  - `publicDecrypt` only works on handles marked publicly decryptable
 *    (FHE.makePubliclyDecryptable). Anything else throws.
 *  - `userDecrypt` only works for accounts on the handle's ACL
 *    (FHE.allow). Reading a value without ACL throws — there is no other
 *    way to get a plaintext out of the vault.
 *
 * Boolean results of gt/le are handles whose vault value is 0n or 1n,
 * mirroring ebool handles. Arithmetic wraps modulo 2^64 like euint64.
 *
 * This is a test double, not cryptography: it exists so the simulator
 * and its tests exercise the real privacy rules (who may decrypt what,
 * and when) without a chain, a relayer, or network access.
 */

import { randomBytes } from "crypto";

/** Opaque ciphertext handle: 0x followed by 64 hex chars. */
export type Handle = string;

/** Thrown when a decrypt is attempted without the required ACL grant. */
export class AclError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AclError";
  }
}

/** Thrown when a handle does not exist in the vault. */
export class UnknownHandleError extends Error {
  constructor(handle: string) {
    super(`unknown FHE handle: ${handle}`);
    this.name = "UnknownHandleError";
  }
}

interface VaultEntry {
  value: bigint;
  publiclyDecryptable: boolean;
  acl: Set<string>;
}

const UINT64_MODULUS = 1n << 64n;

function wrap64(value: bigint): bigint {
  const wrapped = value % UINT64_MODULUS;
  return wrapped >= 0n ? wrapped : wrapped + UINT64_MODULUS;
}

export class MockFhe {
  private readonly vault = new Map<Handle, VaultEntry>();

  // ------------------------------------------------------------------
  // Encryption / constants
  // ------------------------------------------------------------------

  /**
   * Encrypt a plaintext value into a fresh opaque handle.
   * The new handle has an empty ACL and is not publicly decryptable;
   * grant access with allow() / makePubliclyDecryptable().
   */
  encrypt(value: bigint): Handle {
    return this.store(wrap64(value));
  }

  /** Encrypt a boolean (FHE.asEbool equivalent). */
  encryptBool(value: boolean): Handle {
    return this.store(value ? 1n : 0n);
  }

  // ------------------------------------------------------------------
  // ACL management (FHE.allow / FHE.makePubliclyDecryptable)
  // ------------------------------------------------------------------

  /** Grant `account` user-decryption rights for `handle`. */
  allow(handle: Handle, account: string): void {
    if (!account) {
      throw new AclError("allow() requires a non-empty account");
    }
    this.entry(handle).acl.add(account);
  }

  /** Mark `handle` publicly decryptable by anyone (irreversible, as on chain). */
  makePubliclyDecryptable(handle: Handle): void {
    this.entry(handle).publiclyDecryptable = true;
  }

  /** True iff `handle` has been marked publicly decryptable. */
  isPubliclyDecryptable(handle: Handle): boolean {
    return this.entry(handle).publiclyDecryptable;
  }

  /** True iff `account` is on the ACL of `handle`. */
  isAllowed(handle: Handle, account: string): boolean {
    return this.entry(handle).acl.has(account);
  }

  // ------------------------------------------------------------------
  // Homomorphic operations (computed inside the vault, new handles out)
  // ------------------------------------------------------------------

  /** FHE.gt: encrypted strict greater-than. Result is a bool handle. */
  gt(a: Handle, b: Handle): Handle {
    return this.store(this.valueOf(a) > this.valueOf(b) ? 1n : 0n);
  }

  /** FHE.le: encrypted less-or-equal. Result is a bool handle. */
  le(a: Handle, b: Handle): Handle {
    return this.store(this.valueOf(a) <= this.valueOf(b) ? 1n : 0n);
  }

  /** FHE.select: pick `a` when the bool handle is 1, else `b`. */
  select(condition: Handle, a: Handle, b: Handle): Handle {
    return this.store(this.valueOf(condition) !== 0n ? this.valueOf(a) : this.valueOf(b));
  }

  /** FHE.add on euint64 values (wraps modulo 2^64). */
  add(a: Handle, b: Handle): Handle {
    return this.store(wrap64(this.valueOf(a) + this.valueOf(b)));
  }

  /** FHE.sub on euint64 values (wraps modulo 2^64). */
  sub(a: Handle, b: Handle): Handle {
    return this.store(wrap64(this.valueOf(a) - this.valueOf(b)));
  }

  /** Encrypted minimum, via select(le(a, b), a, b) — as the contracts do. */
  min(a: Handle, b: Handle): Handle {
    return this.select(this.le(a, b), a, b);
  }

  // ------------------------------------------------------------------
  // Decryption (the only ways plaintext leaves the vault)
  // ------------------------------------------------------------------

  /**
   * Public decryption (KMS publicDecrypt). Throws unless the handle was
   * marked publicly decryptable — mirroring the on-chain rule that only
   * handles passed to FHE.makePubliclyDecryptable can ever be revealed.
   */
  publicDecrypt(handle: Handle): bigint {
    const entry = this.entry(handle);
    if (!entry.publiclyDecryptable) {
      throw new AclError(
        `handle ${handle} is not publicly decryptable; publicDecrypt refused`
      );
    }
    return entry.value;
  }

  /**
   * User decryption for `account`. Throws unless the account is on the
   * handle's ACL (publicly decryptable handles are readable by anyone,
   * since their value is public by definition).
   */
  userDecrypt(handle: Handle, account: string): bigint {
    const entry = this.entry(handle);
    if (!account) {
      throw new AclError("userDecrypt requires a non-empty account");
    }
    if (!entry.publiclyDecryptable && !entry.acl.has(account)) {
      throw new AclError(
        `account ${account} has no ACL grant for handle ${handle}; userDecrypt refused`
      );
    }
    return entry.value;
  }

  // ------------------------------------------------------------------
  // Internals
  // ------------------------------------------------------------------

  private store(value: bigint): Handle {
    let handle: Handle;
    do {
      handle = `0x${randomBytes(32).toString("hex")}`;
    } while (this.vault.has(handle));
    this.vault.set(handle, {
      value,
      publiclyDecryptable: false,
      acl: new Set<string>(),
    });
    return handle;
  }

  private entry(handle: Handle): VaultEntry {
    const entry = this.vault.get(handle);
    if (!entry) {
      throw new UnknownHandleError(handle);
    }
    return entry;
  }

  /** Coprocessor-side read. Never exposed outside this class. */
  private valueOf(handle: Handle): bigint {
    return this.entry(handle).value;
  }
}
