/** @type {import('jest').Config} */
export default {
    testMatch: ['**/tests/**/*.test.js'],
    testEnvironment: 'node',
    transform: {},
    // Guards against --runInBand / --maxWorkers=1 -- see roadmap card 39e02f07
    // and tests/guards/no-single-worker.globalSetup.js for why.
    globalSetup: '<rootDir>/tests/guards/no-single-worker.globalSetup.js',
    // One worker process per test file. The tree-sitter addon is a process
    // singleton while jest gives each file a fresh vm context, so a second
    // file that parses in a reused worker gets trees with an undefined
    // rootNode and init() silently builds an empty index (card e891ff6c).
    // Any idle worker exceeds 1 KB, so jest-worker restarts it after every
    // file. Must stay an absolute size: values in (0, 1] are read as a
    // fraction of total RAM and would never trigger.
    workerIdleMemoryLimit: '1KB',
};
