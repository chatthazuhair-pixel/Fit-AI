# FitAI

A practical, teen-safe fitness and nutrition companion built with Node.js, Express, TypeScript, Firebase Authentication, Cloud Firestore, and the Gemini API.

**Live application:** https://fit-ai-strong.vercel.app

## What you can do
- **Google Sign-In & Onboarding:** Sign in with Google to save your display name, age group (`teen` or `adult`), fitness goal, experience level, available equipment, and dietary preference in Cloud Firestore—or try FitAI immediately in guest mode.
- **Personalized Workouts & Guided Timer:** Choose from five training methods (Timed Circuit, Strength & Resistance, HIIT Conditioning, Mobility & Core, EMOM Rhythm) and durations from 5 to 40 minutes. Follow the step-by-step guided workout timer across warm-up, all planned main rounds with recovery intervals, and cool-down.
- **Food Catalogue & Meal Logging:** Search 80+ everyday foods across categories, pick familiar household portions (bowls, plates, cups, or standard servings), log meals by meal slot (`Breakfast`, `Lunch`, `Dinner`, `Snack`), and browse goal/diet-tailored meal suggestions.
- **Monthly History Calendar:** Review daily calories eaten, protein intake, workouts completed, estimated calories burned, consistency score, and end-of-month coaching recaps.
- **AI Coach:** Ask the Gemini-powered FitAI Coach questions tailored to your profile, recent workouts, and today’s logged meals (with age-appropriate guardrails for users under 18).
- **Exports:** Download a formatted PDF report or a complete JSON backup of your records.

## Architecture & Tech Stack
- **Backend:** Express 5 (`server.ts`) serving `/api/*` routes, PDF generation (`pdfkit`), food catalogue resolution, workout generation, and the server-side Gemini proxy (`@google/genai`).
- **Frontend:** TypeScript (`src/client/app.ts`, `src/client/firebase.ts`) bundled with `esbuild` to `static/client.js`, paired with `static/index.html` and Chart.js.
- **Persistence & Auth:** Firebase Authentication (Google Sign-In) and Cloud Firestore (`users/{userId}/profile`, `users/{userId}/meals`, `users/{userId}/workouts`) protected by `firestore.rules`. Guest sessions use an ephemeral in-memory server store.

## Local Development & Verification
1. Install dependencies:
   ```bash
   npm install
   ```
2. Optional environment variables (for server-side AI Coach):
   - `GEMINI_API_KEY` — Google Gemini Developer API key (server-side only; never expose in frontend code or `firebase-applet-config.json`)
   - `GEMINI_MODEL` — defaults to `gemini-2.5-flash`
   - `USER_DAILY_LIMIT` — per-user daily AI request cap (default `10`)
   - `GLOBAL_DAILY_LIMIT` — daily global AI request cap (default `200`)
   - `RETENTION_DAYS` — guest session retention window in days (default `60`)
3. Run checks and start locally on port `3000`:
   ```bash
   npm run lint
   npm run build
   npm test
   npx eslint firestore.rules
   npm run dev
   ```

## Deployment Notes (Vercel & Firebase)
- Vercel deploys `server.ts` via `vercel.json` (`framework: "express"`). Configure `GEMINI_API_KEY` in Vercel Project Settings -> Environment Variables (never commit `.env` or private keys).
- Add your production domain (`fit-ai-strong.vercel.app`) to **Firebase Console -> Authentication -> Settings -> Authorized domains**.
- Keep your Firebase Web API key in `firebase-applet-config.json` restricted in Google Cloud Console to required Firebase client APIs and authorized HTTP referrers.

## Food Catalogue & Safety Disclaimers
- Generic nutrition values are approximate reference estimates informed by [USDA FoodData Central](https://fdc.nal.usda.gov/); this is not a live USDA database connection. Brands, recipes, cooking methods, and portion sizes affect actual nutrition.
- Workout calorie-burn numbers use standard MET formulas and reference weights as rough estimates—not medical or clinical measurements.
- FitAI provides general wellness information, not medical advice or a substitute for a qualified professional. For users under 18, FitAI omits weight-loss targets and restrictive eating advice.
