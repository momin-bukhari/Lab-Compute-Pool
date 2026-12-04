/**
 * Express request augmentation for the worker identity.
 *
 * Dashboard authentication uses the `user` property that Express and Passport
 * already declare; the project's `AuthenticatedUser` shape is applied by casts at
 * the three places that read it (the roles guard, the current-user decorator and
 * each controller's parameter decorator), because redeclaring `user` with a
 * narrower type would conflict with Express's own global declaration.
 *
 * The worker identity has no such upstream declaration, so it is added here. The
 * file has an `import` and therefore is a module, which makes the `declare global`
 * block a legal augmentation rather than a script-level redeclaration.
 *
 * `main.ts` imports this module for its side effect so the augmentation is always
 * part of the program.
 */
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Authenticated lab machine, present on worker-protected routes. */
      worker?: WorkerRequestContext;
    }
  }
}

/** The worker identity attached to a worker-facing request. */
export interface WorkerRequestContext {
  id: string;
  hostname: string;
  approvalStatus: string;
  runtimeStatus: string;
}

export {};
