import type { User } from 'grammy/types';
import { reviewer } from '../copy';

/**
 * The name shown for a reviewer: first plus last name, or @username when the
 * first name is shorter than two characters. Capped at 64 characters.
 */
export function reviewerName(user: User | undefined): string {
  if (!user) return reviewer.fallbackName;
  const first = user.first_name.trim();
  const full = [first, user.last_name?.trim()].filter(Boolean).join(' ');
  if (first.length < 2 && user.username) return `@${user.username}`.slice(0, 64);
  return (full || reviewer.fallbackName).slice(0, 64);
}
