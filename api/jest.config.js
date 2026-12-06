/**
 * Jest configuration for the Lab Compute Pool API.
 *
 * Two projects are defined so the suites can be run independently:
 *
 *   unit        - pure logic and fakes, no database, fast, runnable anywhere.
 *   integration - exercises a real PostgreSQL database (including the
 *                 FOR UPDATE SKIP LOCKED claim under real concurrency).
 *
 * `npm test` runs both. `npm run test:unit` and `npm run test:integration`
 * select one project at a time, which is how the CI order (fast first, then the
 * database suite) is expressed. The integration scripts additionally pass
 * --runInBand so database suites never overlap.
 *
 * The integration project reads TEST_DATABASE_URL rather than DATABASE_URL so a
 * developer's development rows are never truncated by a test run. When the
 * variable is missing the database suites skip themselves individually rather
 * than failing, so `npm test` still works on a machine without PostgreSQL.
 */
const common = {
  rootDir: __dirname,
  // ts-jest compiles the TypeScript on the fly, which is what lets the tests
  // import the real source files instead of a built copy.
  preset: 'ts-jest',
  testEnvironment: 'node',
  moduleFileExtensions: ['ts', 'js', 'json'],
  // Resolve the same `@/*` alias the application uses, so tests import modules
  // exactly the way the source does.
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1',
  },
};

module.exports = {
  // The Jest default of 5 s is too short for Argon2id hashing and Prisma's first
  // connection on a cold database. It has to live at the root: Jest rejects
  // per-project timeout overrides.
  testTimeout: 30_000,
  projects: [
    {
      ...common,
      displayName: 'unit',
      // Unit tests live in test/<module>/ next to their integration siblings; the
      // naming convention is *.unit.spec.ts.
      testMatch: ['<rootDir>/test/**/*.unit.spec.ts'],
      setupFiles: ['<rootDir>/test/setup/unit-env.ts'],
    },
    {
      ...common,
      displayName: 'integration',
      // Jest 29 needs the ESM-only scheduler compiled to CommonJS in its runtime.
      transform: { '^.+\\.[jt]s$': ['ts-jest', { tsconfig: { allowJs: true } }] },
      transformIgnorePatterns: ['/node_modules/(?!@nestjs/schedule/)'],
      testMatch: ['<rootDir>/test/**/*.integration.spec.ts'],
      setupFiles: ['<rootDir>/test/setup/integration-env.ts'],
    },
  ],
};
