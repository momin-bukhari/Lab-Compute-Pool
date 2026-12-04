import { HttpStatus, UnauthorizedException } from '@nestjs/common';
import { ErrorCode } from '../../common/types/error-response';

/**
 * The single failure mode of the login endpoint.
 *
 * Unknown email, wrong password, corrupt password hash and disabled account all
 * produce this exception. The message is deliberately generic so the response
 * cannot be used to discover which accounts exist.
 */
export class InvalidCredentialsException extends UnauthorizedException {
  constructor() {
    super({
      statusCode: HttpStatus.UNAUTHORIZED,
      code: ErrorCode.InvalidCredentials,
      message: 'Invalid email or password',
    });
  }
}
