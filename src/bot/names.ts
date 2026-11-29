import type { User } from 'grammy/types';
import { reviewer } from '../copy/reviewer';

export function reviewerName(user: User | undefined): string {
  if (!user) return reviewer.fallbackName;
  const first = user.first_name.trim();
  const full = [first, user.last_name?.trim()].filter(Boolean).join(' ');
  if (first.length < 2 && user.username) return `@${user.username}`.slice(0, 64);
  return (full || reviewer.fallbackName).slice(0, 64);
}
