import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**', 'coverage/**', 'eslint.config.mjs', 'ecosystem.config.cjs'] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      'no-console': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/explicit-member-accessibility': 'error',
      '@typescript-eslint/member-ordering': [
        'error',
        {
          default: [
            'signature',
            'public-static-field',
            'protected-static-field',
            'private-static-field',
            'public-instance-field',
            'protected-instance-field',
            'private-instance-field',
            'constructor',
            ['public-static-method', 'public-static-get', 'public-static-set'],
            ['protected-static-method', 'protected-static-get', 'protected-static-set'],
            ['private-static-method', 'private-static-get', 'private-static-set'],
            ['public-instance-method', 'public-instance-get', 'public-instance-set'],
            ['protected-instance-method', 'protected-instance-get', 'protected-instance-set'],
            ['private-instance-method', 'private-instance-get', 'private-instance-set'],
          ],
        },
      ],
    },
  },
);
