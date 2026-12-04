import { Transform } from 'class-transformer';
import { IsEmail, IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';

/**
 * Login request body.
 *
 * The email is trimmed here, before validation, because a value copied from an
 * email client often carries surrounding whitespace and `@IsEmail` would reject
 * it. Lowercasing still happens in `AuthService`, so the same normalisation also
 * applies to seeded accounts and to any future account-management endpoint.
 */
export class LoginDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsEmail({}, { message: 'email must be a valid email address' })
  @MaxLength(254, { message: 'email must not exceed 254 characters' })
  email!: string;

  /**
   * A maximum length is enforced to bound hashing cost: Argon2 hashes an
   * arbitrarily long input just as fast, but rejecting a 1 MB password avoids
   * pointless work before the hash even starts.
   */
  @IsString()
  @IsNotEmpty({ message: 'password must not be empty' })
  @MinLength(1)
  @MaxLength(1024, { message: 'password must not exceed 1024 characters' })
  password!: string;
}
