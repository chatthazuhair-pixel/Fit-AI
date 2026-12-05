import { assertFails, assertSucceeds, initializeTestEnvironment } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc, updateDoc, collection, getDocs, serverTimestamp } from "firebase/firestore";
import fs from "node:fs";

async function runTests() {
  const testEnv = await initializeTestEnvironment({
    projectId: "fitai-security-test",
    firestore: {
      rules: fs.readFileSync("firestore.rules", "utf8"),
    },
  });

  const userA = testEnv.authenticatedContext("userA", { email: "a@example.com", email_verified: true });
  const userB = testEnv.authenticatedContext("userB", { email: "b@example.com", email_verified: true });
  const unverified = testEnv.authenticatedContext("userA", { email: "a@example.com", email_verified: false });
  const anon = testEnv.unauthenticatedContext();

  const validProfile = {
    ownerId: "userA",
    displayName: "Alex",
    age_group: "adult",
    goal: "general_fitness",
    level: "beginner",
    equipment: "none",
    diet: "",
    updatedAt: serverTimestamp(),
  };

  // 1. Unauthenticated write fails
  await assertFails(setDoc(doc(anon.firestore(), "users/userA/profile/main"), validProfile));
  // 2. Unverified email fails
  await assertFails(setDoc(doc(unverified.firestore(), "users/userA/profile/main"), validProfile));
  // 3. Valid owner write succeeds
  await assertSucceeds(setDoc(doc(userA.firestore(), "users/userA/profile/main"), validProfile));
  // 4. Cross-user read fails
  await assertFails(getDoc(doc(userB.firestore(), "users/userA/profile/main")));
  // 5. Shadow field fails
  await assertFails(
    setDoc(doc(userA.firestore(), "users/userA/profile/main"), { ...validProfile, isAdmin: true })
  );
  // 6. Wrong profile docId fails
  await assertFails(setDoc(doc(userA.firestore(), "users/userA/profile/other"), validProfile));
  // 7. OwnerId spoofing fails
  await assertFails(
    setDoc(doc(userA.firestore(), "users/userA/meals/meal1"), {
      ownerId: "userB",
      day: "2026-12-05",
      foodId: "apple_raw",
      name: "Apple",
      meal_type: "Snack",
      portion: "1 medium apple",
      grams: 182,
      kcal: 94.6,
      protein: 0.5,
      carbs: 25.1,
      fat: 0.3,
      createdAt: serverTimestamp(),
    })
  );
  // 8. Oversized string fails
  await assertFails(
    setDoc(doc(userA.firestore(), "users/userA/meals/meal2"), {
      ownerId: "userA",
      day: "2026-12-05",
      foodId: "apple_raw",
      name: "A".repeat(200),
      meal_type: "Snack",
      portion: "1 medium apple",
      grams: 182,
      kcal: 94.6,
      protein: 0.5,
      carbs: 25.1,
      fat: 0.3,
      createdAt: serverTimestamp(),
    })
  );
  // 9. Out-of-range grams fails
  await assertFails(
    setDoc(doc(userA.firestore(), "users/userA/meals/meal3"), {
      ownerId: "userA",
      day: "2026-12-05",
      foodId: "apple_raw",
      name: "Apple",
      meal_type: "Snack",
      portion: "1 medium apple",
      grams: -10,
      kcal: 94.6,
      protein: 0.5,
      carbs: 25.1,
      fat: 0.3,
      createdAt: serverTimestamp(),
    })
  );
  // 10. Fake client timestamp fails
  await assertFails(
    setDoc(doc(userA.firestore(), "users/userA/meals/meal4"), {
      ownerId: "userA",
      day: "2026-12-05",
      foodId: "apple_raw",
      name: "Apple",
      meal_type: "Snack",
      portion: "1 medium apple",
      grams: 182,
      kcal: 94.6,
      protein: 0.5,
      carbs: 25.1,
      fat: 0.3,
      createdAt: new Date("2020-01-01"),
    })
  );
  // 11. Immutable ownerId update fails
  await assertFails(
    updateDoc(doc(userA.firestore(), "users/userA/profile/main"), { ownerId: "userB" })
  );
  // 12. Cross-user list fails
  await assertFails(getDocs(collection(userB.firestore(), "users/userA/meals")));

  // 13. Valid workout with caloriesBurned and exercises succeeds
  await assertSucceeds(
    setDoc(doc(userA.firestore(), "users/userA/workouts/wk1"), {
      ownerId: "userA",
      day: "2026-12-05",
      minutes: 20,
      level: "intermediate",
      method: "strength",
      caloriesBurned: 112,
      exercises: ["Dumbbell goblet squats & overhead press", "Bird-dog reach"],
      createdAt: serverTimestamp(),
    })
  );

  // 14. Workout with invalid caloriesBurned or oversized exercises fails
  await assertFails(
    setDoc(doc(userA.firestore(), "users/userA/workouts/wk2"), {
      ownerId: "userA",
      day: "2026-12-05",
      minutes: 20,
      level: "intermediate",
      method: "strength",
      caloriesBurned: 0,
      exercises: [],
      createdAt: serverTimestamp(),
    })
  );

  await testEnv.cleanup();
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
