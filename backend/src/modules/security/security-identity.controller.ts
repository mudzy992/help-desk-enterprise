import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  HttpCode,
  HttpException,
  HttpStatus,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { IsObject, IsOptional, IsString, MaxLength } from 'class-validator';
import { SessionAuthenticationGuard } from '../authentication/session-authentication.guard';
import {
  type AuthenticatedHttpRequest,
  readPrincipalContext,
  readSessionId,
} from '../authentication/authenticated-request';
import { readSignInContext } from '../authentication/read-sign-in-context';
import { IdentityPasskeyService, PasskeyIdentityError } from './identity-passkey.service';
import { StepUpPurposeError, StepUpPurposeService } from './step-up-purpose.service';
import { stepUpPurposes, type StepUpPurpose } from './step-up-purposes';

/**
 * Paket 5.4.0-a (M1): passkey step-up for sensitive actions ("Potvrdi
 * passkeyjem" next to the TOTP code prompt). Session-authenticated only —
 * the caller acts on their own identity confirmation.
 *
 * W2.48 (`BA-security-04`): the purpose is **server-owned**. The body still carries it, but only
 * values from `step-up-purposes.ts` are accepted, and a privileged purpose is issued only to a
 * subject that holds the role its action requires — checked here, before any challenge exists.
 * Markers are still keyed per purpose, so one action's proof is never accepted by another.
 */
export const defaultIdentityPurpose = stepUpPurposes.identity;

export class PasskeyStepUpStartDto {
  @IsOptional()
  @IsString()
  @MaxLength(64)
  purpose?: string;
}

export class PasskeyStepUpVerifyDto {
  @IsObject()
  assertion!: Record<string, unknown>;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  purpose?: string;
}

@Controller('security/identity')
@UseGuards(SessionAuthenticationGuard)
@UsePipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }))
export class SecurityIdentityController {
  constructor(
    private readonly identityPasskeyService: IdentityPasskeyService,
    private readonly stepUpPurposes: StepUpPurposeService,
  ) {}

  @Post('passkey/start')
  @HttpCode(200)
  async start(
    @Req() request: AuthenticatedHttpRequest,
    @Body() body: PasskeyStepUpStartDto,
  ): Promise<{ options: Record<string, unknown> }> {
    const subjectId = this.subjectId(request);
    const purpose = await this.resolvePurpose(subjectId, body.purpose);
    return this.identityPasskeyService
      .start(this.sessionId(request), subjectId, purpose)
      .catch(this.mapError);
  }

  @Post('passkey/verify')
  @HttpCode(204)
  async verify(
    @Req() request: AuthenticatedHttpRequest,
    @Body() body: PasskeyStepUpVerifyDto,
  ): Promise<void> {
    const subjectId = this.subjectId(request);
    const purpose = await this.resolvePurpose(subjectId, body.purpose);
    await this.identityPasskeyService
      .verify(
        this.sessionId(request),
        subjectId,
        purpose,
        body.assertion,
        readSignInContext(request).ipAddress,
      )
      .catch(this.mapError);
  }

  private subjectId(request: AuthenticatedHttpRequest): string {
    const context = readPrincipalContext(request);
    if (context === null) {
      throw new UnauthorizedException({ code: 'SESSION_NOT_FOUND' });
    }
    return context.subjectId;
  }

  private sessionId(request: AuthenticatedHttpRequest): string {
    const sessionId = readSessionId(request);
    if (sessionId === null) {
      // Step-up is bound to the registry session; legacy no-sid tokens must
      // re-authenticate before confirming anything.
      throw new UnauthorizedException({ code: 'SESSION_NOT_FOUND' });
    }
    return sessionId;
  }

  /** W2.48: the client may choose a purpose only from the registry and only its own actions. */
  private async resolvePurpose(
    subjectId: string,
    requested: string | undefined,
  ): Promise<StepUpPurpose> {
    return this.stepUpPurposes.resolveForSubject(subjectId, requested).catch((error: unknown) => {
      if (error instanceof StepUpPurposeError) {
        throw error.code === 'STEP_UP_PURPOSE_FORBIDDEN'
          ? new ForbiddenException({ code: error.code })
          : new BadRequestException({ code: error.code });
      }
      throw error;
    });
  }

  private mapError(error: unknown): never {
    if (error instanceof PasskeyIdentityError) {
      /*
        W2.65 (`BA-security-10`): a spent ceremony budget is its own answer. 429
        with `Retry-After` tells the client to wait — answering 401 would read as
        "your session is gone" and push the user to re-authenticate instead of
        letting the window drain.
      */
      if (error.code === 'STEP_UP_RATE_LIMITED') {
        throw new HttpException(
          { code: error.code, message: 'Too many step-up attempts for this session' },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      throw new UnauthorizedException({
        code: error.code,
        ...(error.code === 'IDENTITY_CONFIRMATION_REQUIRED' ? { method: 'passkey' } : {}),
      });
    }
    throw error;
  }
}
