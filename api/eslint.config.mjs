import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';

/**
 * ESLint configuration for the Lab Compute Pool API.
 *
 * The rule set is deliberately small and focused on correctness rather than
 * style: Prettier owns formatting, so the lint rules that duplicate it are
 * disabled. What remains catches bugs the compiler cannot see on its own, such
 * as a floating promise, an unhandled `any`, or an unused variable.
 */
export default tseslint.config(
  {
    // Build output, dependencies and generated Prisma client are not our source.
    ignores: ['dist/**', 'node_modules/**', 'coverage/**', 'prisma/migrations/**'],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        // Type-aware rules need the program; using the tsconfig keeps the
        // project references and path aliases consistent with the build.
        project: './tsconfig.json',
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // An unused variable is usually a leftover from a refactor. The compiler
      // already errors on it; the underscore prefix marks an intentional ignore
      // (for example an unused `_request` parameter kept for readability).
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      // `any` defeats the strict TypeScript settings this project relies on.
      '@typescript-eslint/no-explicit-any': 'error',
      // An unawaited promise is a common source of silent failures in NestJS
      // request handlers.
      '@typescript-eslint/no-floating-promises': 'error',
      // Decorators and dependency injection require parameter properties.
      '@typescript-eslint/no-useless-constructor': 'off',
    },
  },
  {
    // Tests use Jest globals and are allowed to be slightly looser.
    files: ['test/**/*.ts', 'prisma/seed.ts'],
    rules: {
      '@typescript-eslint/no-floating-promises': 'off',
    },
  },
);
