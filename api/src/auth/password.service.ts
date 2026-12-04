import { Injectable } from '@nestjs/common';
import { hash, verify, Algorithm } from '@node-rs/argon2';

/**
 * Argon2id password hashing.
 *
 * Argon2id is the algorithm recommended by RFC 9106 and is the one required by
 * the project brief. `@node-rs/argon2` is a native binding, so hashing happens
 * off the JavaScript heap without a per-call subprocess.
 *
 * Parameters follow the OWASP recommendation for interactive logins:
 * 19 MiB of memory, 2 iterations, 1 degree of parallelism. The cost is tuned so
 * a login takes roughly 50-100 ms on a lab server, which is slow enough to make
 * offline guessing expensive and fast enough not to be a denial-of-service
 * vector on its own. Login rate limiting covers the online case.
 */
@Injectable()
export class PasswordService {
  private readonly options = {
    algorithm: Algorithm.Argon2id,
    memoryCost: 19_456, // KiB, i.e. 19 MiB
    timeCost: 2,
    parallelism: 1,
  };

  /**
   * Hashes a plaintext password. The salt is generated per call and embedded in
   * the returned PHC string, so two identical passwords produce different
   * hashes and stored values cannot be compared for equality.
   */
  async hashPassword(plainText: string): Promise<string> {
    return hash(plainText, this.options);
  }

  /**
   * Verifies a plaintext password against a stored PHC string.
   *
   * Returns false rather than throwing on a malformed stored hash so a corrupt
   * row cannot crash a login request.
   */
  async verifyPassword(plainText: string, storedHash: string): Promise<boolean> {
    try {
      return await verify(storedHash, plainText);
    } catch {
      return false;
    }
  }
}
