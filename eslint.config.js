// @ts-check
import js from '@eslint/js';
import tseslint from '@typescript-eslint/eslint-plugin';
import tsParser from '@typescript-eslint/parser';
import prettierConfig from 'eslint-config-prettier';
import globals from 'globals';

export default [
  {
    ignores: [
      '**/dist/**',
      '**/build/**',
      '**/node_modules/**',
      '**/.netlify/**',
      '**/coverage/**',
    ],
  },
  js.configs.recommended,
  {
    files: ['**/*.ts', '**/*.tsx'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaFeatures: { jsx: true },
      },
    },
    plugins: {
      '@typescript-eslint': tseslint,
    },
    rules: {
      ...tseslint.configs.recommended.rules,
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      'no-console': ['warn', { allow: ['warn', 'error'] }],
      // TypeScript's own checker already validates every identifier,
      // including ambient lib types like RequestInit/RequestInfo that
      // aren't real JS globals — no-undef doesn't know about those and
      // false-positives on them.
      'no-undef': 'off',
    },
  },
  {
    files: ['apps/api/**/*.ts'],
    languageOptions: {
      globals: { ...globals.node },
    },
  },
  {
    files: ['apps/web/**/*.ts', 'apps/web/**/*.tsx'],
    languageOptions: {
      globals: { ...globals.browser },
    },
  },
  {
    // Decision 113: components/Form.tsx puts the error beside the button. A
    // form written by hand forgets to, and its message ends up off the screen.
    files: ['apps/web/src/**/*.tsx'],
    ignores: ['apps/web/src/components/Form.tsx'],
    rules: {
      'no-restricted-syntax': [
        'error',
        { selector: "JSXOpeningElement[name.name='form']", message: 'Use <Form> from components/Form.tsx, which shows the error right above the buttons.' },
      ],
    },
  },
  {
    files: ['*.js', 'scripts/**/*.js'],
    languageOptions: {
      globals: { ...globals.node },
    },
  },
  {
    // A classic (non-module) service worker script, run in its own
    // ServiceWorkerGlobalScope — not the browser globals block above
    // (no `window`/`document` there) and not Node either.
    files: ['apps/web/public/sw.js'],
    languageOptions: {
      globals: { ...globals.serviceworker },
    },
  },
  prettierConfig,
];
