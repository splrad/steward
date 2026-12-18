// Windows can briefly retain handles after a test's child process exits.
export const temporaryDirectoryCleanup = Object.freeze({
  recursive: true,
  force: true,
  maxRetries: process.platform === 'win32' ? 5 : 0,
  retryDelay: 200,
});
