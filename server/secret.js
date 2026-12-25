// The one place JWT_SECRET is read. It signs login tokens and derives the key
// that encrypts API keys at rest, so a guessable value is a full compromise.
// In production, refuse to start with a missing, default or short secret.
const DEFAULTS = new Set(['change-me-in-production', 'dev-secret-change-in-production', 'your-very-long-random-secret-here'])

export function checkSecret(value, env = 'development') {
  if (env !== 'production') return value || 'dev-secret-change-in-production'
  if (!value || DEFAULTS.has(value) || value.length < 16) {
    throw new Error('JWT_SECRET is missing, a default, or shorter than 16 characters. Set it to a long random string ' +
      '(e.g. `openssl rand -hex 32`) in your .env. If MediaOps already has saved API keys, re-encrypt them with ' +
      'scripts/rekey-config.mjs first, or they will need re-entering.')
  }
  return value
}

export const JWT_SECRET = checkSecret(process.env.JWT_SECRET, process.env.NODE_ENV)
