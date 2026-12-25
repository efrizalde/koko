// The pasted-secret catcher lives in the shared client package so the
// phone's terminal explain holds a secret-looking selection the same way
// the desktop does (#104). This re-export keeps desktop imports as they are.
export * from '../../../../packages/koko-client/src/secretCatcher.ts'
