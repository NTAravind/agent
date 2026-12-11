# Running the Mobile App

## Quick Start (Recommended)

For the most reliable experience, use **EAS Build** with the preview profile:

```bash
eas build --profile preview --platform ios
eas build --platform android
```

Then install the build on your device.

## Development Options

### Option 1: EAS Development Build
```bash
eas build --profile development --platform ios
```
This creates a development client with environment variables embedded.

### Option 2: Set Environment Variables in Terminal
```bash
EXPO_PUBLIC_API_BASE_URL=https://agent-tau-taupe.vercel.app \
EXPO_PUBLIC_SUPABASE_URL=https://jygslsiqxjacwnwmfsgn.supabase.co \
EXPO_PUBLIC_SUPABASE_ANON_KEY=your_key_here \
npx expo start
```

### Option 3: Local Development
```bash
# Copy the example env file
cp apps/mobile/.env.example apps/mobile/.env
# Edit apps/mobile/.env with your local API URL
npx expo start
```

## Why Expo Go Has Issues

Expo Go reads `EXPO_PUBLIC_*` environment variables at **build time**, not at runtime. Since Expo Go uses a cached build, it won't pick up your local `.env` file.

The EAS profiles in `eas.json` already have the production values configured for preview and production builds.

## Troubleshooting

### "Supabase not configured" error
This means `EXPO_PUBLIC_SUPABASE_URL` and `EXPO_PUBLIC_SUPABASE_ANON_KEY` are not available. Use EAS build or set them in your terminal.

### 215 error
Error 215 typically occurs when:
- The app cannot initialize Supabase because environment variables are missing
- The Supabase URL is invalid or unreachable
- The Supabase project may be paused (check if `jygslsiqxjacwnwmfsgn.supabase.co` is accessible)

**Solution**: Use EAS build with the preview profile, or set env vars in your terminal before running expo start.

### Can't sign in
Ensure you're using the correct Supabase project credentials in your env file or EAS profile.