import { input, password } from '@inquirer/prompts';
import { z } from 'zod';
import { signIn } from './api.mjs';
import { saveSession } from './session.mjs';

try {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Run the Slopes login command in an interactive terminal.');
  }
  const email = (await input({
    message: 'Slopes email',
    validate: (value) => z.email().safeParse(value.trim()).success || 'Enter a valid email address.',
  })).trim();
  const secret = await password({
    message: 'Slopes password',
    validate: (value) => value.length > 0 || 'Enter your Slopes password.',
  });
  await saveSession(await signIn(email, secret));
  console.log('Signed in to Slopes.');
} catch (error) {
  console.error(error.name === 'ExitPromptError' ? 'Sign-in canceled.' : error.message);
  process.exitCode = 1;
}
