/** @type {import('jest').Config} */
module.exports = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: 'src',
  testRegex: '.*\\.spec\\.ts$',
  transform: {
    '^.+\\.[tj]s$': [
      'ts-jest',
      {
        tsconfig: {
          module: 'commonjs',
          moduleResolution: 'node',
          allowJs: true,
          esModuleInterop: true,
          strict: true,
          experimentalDecorators: true,
          emitDecoratorMetadata: true,
        },
      },
    ],
  },
  // The security-fixed htmlparser2/domutils versions are ESM-only. Transform
  // this small dependency stack for Jest's Node 22 CJS runtime.
  transformIgnorePatterns: [
    '/node_modules/(?!((htmlparser2|domutils|domhandler|domelementtype|entities|dom-serializer))/)',
  ],
  // The generated Prisma client imports its own files with a `.js` suffix (ESM style).
  moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
  testEnvironment: 'node',
  // W2.20 (`BA-authentication-07`): generate the client when it is missing instead of
  // failing 24 suites on `Cannot find module '../../generated/prisma/client'`. Offline
  // safe — `generate` needs no schema engine binary.
  globalSetup: '<rootDir>/../scripts/jest-prisma-setup.cjs',
  reporters: ['default', '<rootDir>/../scripts/github-jest-reporter.cjs'],
};
