import js from '@eslint/js';
import globals from 'globals';
import typescript from 'typescript-eslint';

export default [
  { ignores: ['dist/', 'tests/node_modules/'] },
  { languageOptions: { globals: globals.node } },
  js.configs.recommended,
  ...typescript.configs.recommended,
  {
    rules: {
      // Libraries are read as they come, and many have no types for what is needed.
      '@typescript-eslint/no-explicit-any': 'off',
      // Instrumentations are loaded one by one, so that one failing stops no other.
      '@typescript-eslint/no-require-imports': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
      ],
      // Wrapped methods need both the integration and what they are called on.
      '@typescript-eslint/no-this-alias': 'off',
      '@typescript-eslint/no-empty-function': 'off',
    },
  },
];
