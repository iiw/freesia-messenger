// The sizes shown under "Why it is built this way". `npm run check`
// measures them again when the repository is around landing/, and fails
// when one no longer holds: the algorithms and commands of the draft, the
// length of an account's secret, and the server's Go code without its
// tests, rounded down to a hundred lines. The captions under the numbers
// (why.numbers in messages/) are inflected for them, in Russian and Arabic
// above all: when a number changes, read the captions again.
export const FACTS = { algorithms: 2, commands: 5, accountBytes: 64, serverLines: 6400 };
