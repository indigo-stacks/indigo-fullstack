import {beforeAll, describe, expect, it} from "vitest";
import {applyD1Migrations, env} from "cloudflare:test";
import {hashPassword as hashLegacyScrypt} from "better-auth/crypto";
import {and, eq} from "drizzle-orm";
import {PBKDF2_SHA512_ITERATIONS} from "@indigo-stacks/better-auth-workers-hash";
import {createDrizzle} from "@/db";
import {account} from "@/db/schema";
import {createAuth} from "@/lib/auth";

function bufferToHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function legacyPbkdf2Sha256(
  password: string,
  iterations: number
): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const hash = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: salt.buffer,
      iterations,
      hash: "SHA-256"
    },
    keyMaterial,
    256
  );

  return `$pbkdf2$${iterations}$${bufferToHex(salt.buffer)}$${bufferToHex(hash)}`;
}

async function getStoredPasswordHash(userId: string): Promise<string | null> {
  const db = createDrizzle((env as Env).DB);
  const rows = await db
    .select({password: account.password})
    .from(account)
    .where(
      and(eq(account.userId, userId), eq(account.providerId, "credential"))
    );

  return rows[0]?.password ?? null;
}

describe("Better Auth password hashing and rehash-on-login", () => {
  beforeAll(async () => {
    await applyD1Migrations((env as Env).DB, env.TEST_MIGRATIONS);
  });

  it("stores new sign-up passwords as PBKDF2-HMAC-SHA512 and rehashes legacy hashes on sign-in", async () => {
    const auth = createAuth(env as Env);
    const db = createDrizzle((env as Env).DB);
    const email = "rehash-integration@example.com";
    const password = "StrongPassword123!";

    // 1. New sign-up stores the current PBKDF2-SHA512 default format.
    const signUpResult = await auth.api.signUpEmail({
      body: {email, password, name: "Rehash User"}
    });
    const userId = signUpResult.user.id;
    const initialHash = await getStoredPasswordHash(userId);

    expect(initialHash).toMatch(
      new RegExp(
        `^\\$pbkdf2-sha512\\$${PBKDF2_SHA512_ITERATIONS}\\$[0-9a-f]{32}\\$[0-9a-f]{64}$`
      )
    );

    // 2. Replace with a legacy PBKDF2-SHA256 hash; wrong password must not rehash.
    const sha256Hash = await legacyPbkdf2Sha256(password, 1000);
    await db
      .update(account)
      .set({password: sha256Hash})
      .where(
        and(eq(account.userId, userId), eq(account.providerId, "credential"))
      );

    await expect(
      auth.api.signInEmail({body: {email, password: "WrongPassword123!"}})
    ).rejects.toThrow();
    expect(await getStoredPasswordHash(userId)).toBe(sha256Hash);

    // 3. Valid sign-in succeeds and upgrades the stored hash in D1.
    const sha256SignIn = await auth.api.signInEmail({
      body: {email, password}
    });
    expect(sha256SignIn.user.id).toBe(userId);

    const upgradedFromSha256 = await getStoredPasswordHash(userId);
    expect(upgradedFromSha256).not.toBe(sha256Hash);
    expect(upgradedFromSha256).toMatch(
      new RegExp(
        `^\\$pbkdf2-sha512\\$${PBKDF2_SHA512_ITERATIONS}\\$[0-9a-f]{32}\\$[0-9a-f]{64}$`
      )
    );

    // 4. Subsequent sign-in against the upgraded hash succeeds without rewriting it.
    await auth.api.signInEmail({body: {email, password}});
    expect(await getStoredPasswordHash(userId)).toBe(upgradedFromSha256);

    // 5. Replace with a legacy Better Auth scrypt hash; valid sign-in upgrades it too.
    const scryptHash = await hashLegacyScrypt(password);
    await db
      .update(account)
      .set({password: scryptHash})
      .where(
        and(eq(account.userId, userId), eq(account.providerId, "credential"))
      );

    const scryptSignIn = await auth.api.signInEmail({
      body: {email, password}
    });
    expect(scryptSignIn.user.id).toBe(userId);

    const upgradedFromScrypt = await getStoredPasswordHash(userId);
    expect(upgradedFromScrypt).not.toBe(scryptHash);
    expect(upgradedFromScrypt).toMatch(
      new RegExp(
        `^\\$pbkdf2-sha512\\$${PBKDF2_SHA512_ITERATIONS}\\$[0-9a-f]{32}\\$[0-9a-f]{64}$`
      )
    );
  });
});
