import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import configuration from './configuration';
import { validateEnvironment } from './env.validation';

/**
 * Loads, validates and exposes the application configuration.
 *
 * The module is global because configuration is read by nearly every module and
 * threading the provider through each import list adds noise. Validation runs
 * once, at startup: `validate` is called by `@nestjs/config` before the module
 * is registered, so an invalid environment stops the process immediately with a
 * readable message.
 *
 * `cache: true` makes repeated `ConfigService.get` calls read the parsed object
 * rather than re-reading `process.env`.
 */
@Global()
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      envFilePath: ['.env'],
      validate: validateEnvironment,
      // `load` registers the factory under its `KEY` token, which is how feature
      // modules inject the typed configuration. Wiring the default export keeps the
      // token identical to `import configuration from '../config/configuration'`.
      load: [configuration],
    }),
  ],
})
export class ConfigurationModule {}
