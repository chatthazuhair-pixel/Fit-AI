# FitAI Security Specification

## 1. Data Invariants
1. **Strict Ownership**: Every document under `/users/{userId}/profile/{docId}`, `/users/{userId}/meals/{mealId}`, and `/users/{userId}/workouts/{workoutId}` belongs exclusively to `userId` and must match `request.auth.uid` with `request.auth.token.email_verified == true`.
2. **Identity Integrity**: Every document must carry `ownerId == request.auth.uid`, and `ownerId` is immutable after creation.
3. **Zero Unverified / Cross-User Access**: No user can read, list, create, update, or delete another user's profile, meal entries, or workout entries, and unverified tokens are rejected.
4. **Strict Field Allowlisting & Boundary Checks**: Shadow fields are rejected via `keys().hasAll(...) && keys().hasOnly(...)`, string fields are length-bounded, numeric fields are range-bounded, and timestamps must equal `request.time`.
5. **Path Hardening**: All path variables (`userId`, `mealId`, `workoutId`) must match `^[a-zA-Z0-9_-]+$` and stay within 128 characters. Profile `docId` is strictly restricted to `'main'`.

## 2. The "Dirty Dozen" Payloads
1. **Unauthenticated Write**: Create profile with `request.auth == null`. Expected: `PERMISSION_DENIED`.
2. **Unverified Email Spoof**: Create meal with `email_verified: false`. Expected: `PERMISSION_DENIED`.
3. **Cross-User Profile Read**: User B reads `/users/userA/profile/main`. Expected: `PERMISSION_DENIED`.
4. **OwnerId Spoofing on Create**: User A writes `/users/userA/meals/m1` with `ownerId: "userB"`. Expected: `PERMISSION_DENIED`.
5. **Shadow Field Injection on Profile**: User A creates profile with extra field `isAdmin: true`. Expected: `PERMISSION_DENIED`.
6. **Profile DocId Poisoning**: User A writes `/users/userA/profile/secret` instead of `main`. Expected: `PERMISSION_DENIED`.
7. **Oversized String / Resource Poisoning**: User A writes meal with `name` of 500 characters (`> 120`). Expected: `PERMISSION_DENIED`.
8. **Out-of-Range Numeric Value**: User A logs meal with `grams: -50` or `grams: 99999`. Expected: `PERMISSION_DENIED`.
9. **Fake Client Timestamp**: User A writes meal with `createdAt` set to a past client timestamp instead of `request.time`. Expected: `PERMISSION_DENIED`.
10. **Immutable OwnerId Mutation**: User A updates `/users/userA/profile/main` changing `ownerId`. Expected: `PERMISSION_DENIED`.
11. **Invalid Enum Value**: User A writes profile with `age_group: "child"` or meal with `meal_type: "Midnight"`. Expected: `PERMISSION_DENIED`.
12. **Cross-User Collection List**: User B runs `list` on `/users/userA/meals`. Expected: `PERMISSION_DENIED`.
