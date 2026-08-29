import { prisma } from "./lib/prisma";
import type { MessageType } from "./lib/types";

export type UserQueryResult = {
    id: string;
    solvedProblems: string[];
    skills: string[];
    activityDate: Date | null;
    activityAcceptedSubmissions: number | null;
};

class SQLCTETransactionBuilder {
    private clauses: string[] = [];
    private params: any[] = [];

    add(sql: string, values: any[]) {
        let paramIndex = this.params.length + 1;
        let processedSql = sql.trim();
        for (let i = 0; i < values.length; i++) {
            processedSql = processedSql.replace('?', `$${paramIndex}`);
            paramIndex++;
        }
        const clauseName = `step_${this.clauses.length + 1}`;
        const sqlWithReturning = processedSql.toUpperCase().includes("RETURNING")
            ? processedSql
            : `${processedSql} RETURNING 1`;

        this.clauses.push(`${clauseName} AS (\n  ${sqlWithReturning}\n)`);
        this.params.push(...values);
    }

    build() {
        if (this.clauses.length === 0) {
            return { text: "SELECT 1;", values: [] };
        }
        const text = `WITH ${this.clauses.join(',\n')}\nSELECT 1;`;
        return {
            text,
            values: this.params
        };
    }
}

export async function processor(jobs: MessageType[]) {
    try {
        if (!jobs || jobs.length === 0) return;

        // Group jobs by userId
        const userMap: Record<string, MessageType[]> = {};
        for (const job of jobs) {
            const { userId } = job;
            if (!userMap[userId]) {
                userMap[userId] = [job];
            } else {
                userMap[userId].push(job);
            }
        }

        const userIds = Object.keys(userMap);
        if (userIds.length === 0) return;

        // Collect all unique dates from the jobs to fetch DailyActivity
        const datesSet = new Set<string>();
        const uniqueDates: Date[] = [];
        for (const job of jobs) {
            if (job.runnerType === 'submit') {
                const submissionDate = new Date(job.submissionTime);
                const today = new Date(Date.UTC(submissionDate.getUTCFullYear(), submissionDate.getUTCMonth(), submissionDate.getUTCDate()));
                const iso = today.toISOString();
                if (!datesSet.has(iso)) {
                    datesSet.add(iso);
                    uniqueDates.push(today);
                }
            }
        }

        // If no submission dates are present (e.g. no job is 'submit'), we still need to query User data
        if (uniqueDates.length === 0) {
            const fallback = new Date();
            fallback.setUTCHours(0, 0, 0, 0);
            uniqueDates.push(fallback);
        }

        // Fetch User profile data and DailyActivity records for relevant dates in a single SQL query
        const rows = await prisma.$queryRaw<UserQueryResult[]>`
            SELECT 
                u.id, 
                u."solvedProblems", 
                u.skills, 
                da.date AS "activityDate", 
                da."acceptedSubmissions" AS "activityAcceptedSubmissions"
            FROM "User" u
            LEFT JOIN "DailyActivity" da 
                ON u.id = da."userId" 
                AND da.date = ANY(${uniqueDates})
            WHERE u.id = ANY(${userIds})
        `;

        // Group database rows by User
        interface UserInitialState {
            id: string;
            solvedProblems: Set<string>;
            skills: Set<string>;
            dailyActivities: Map<string, number>; // date ISO -> acceptedSubmissions
        }

        const userStates = new Map<string, UserInitialState>();
        for (const row of rows) {
            let state = userStates.get(row.id);
            if (!state) {
                state = {
                    id: row.id,
                    solvedProblems: new Set(row.solvedProblems || []),
                    skills: new Set(row.skills || []),
                    dailyActivities: new Map()
                };
                userStates.set(row.id, state);
            }
            if (row.activityDate && row.activityAcceptedSubmissions !== null) {
                const dateISO = new Date(row.activityDate).toISOString();
                state.dailyActivities.set(dateISO, row.activityAcceptedSubmissions);
            }
        }

        // In-memory aggregators
        const dailyActivityUpdates = new Map<string, {
            userId: string;
            date: Date;
            month: Date;
            totalSubmissions: number;
            acceptedSubmissions: number;
            dbAcceptedSubmissions: number;
            accumulatedAcceptedSubmissions: number;
            exists: boolean;
        }>();

        const userUpdates = new Map<string, {
            totalSubmissions: number;
            acceptedSubmissions: number;
            acceptedEasy: number;
            totalEasy: number;
            acceptedMedium: number;
            totalMedium: number;
            acceptedHard: number;
            totalHard: number;
            duplicateTotalSubmissions: number;
            duplicateAcceptedSubmissions: number;
            duplicateAcceptedEasy: number;
            duplicateTotalEasy: number;
            duplicateAcceptedMedium: number;
            duplicateTotalMedium: number;
            duplicateAcceptedHard: number;
            duplicateTotalHard: number;
            activeDays: number;
            currentStreak: number;
            solvedProblems: Set<string>;
            skills: Set<string>;
        }>();

        const notifications: Array<{ userId: string; message: string }> = [];
        const submissions: Array<{
            userId: string;
            problemURL: string;
            code: string;
            language: string;
            status: string;
            submittedAt: Date;
            today: Date;
        }> = [];

        const problemUpdates = new Map<string, {
            totalSubmissions: number;
            acceptedSubmissions: number;
        }>();

        const monthlyActivities = new Set<string>(); // Format: "userId_monthISO"

        // Process jobs sequentially per user
        for (const [userId, userJobs] of Object.entries(userMap)) {
            const state = userStates.get(userId);
            if (!state) continue; // Skip if user not found in DB

            // Sort user jobs by submissionTime ascending
            userJobs.sort((a, b) => new Date(a.submissionTime).getTime() - new Date(b.submissionTime).getTime());

            let uUpdate = userUpdates.get(userId);
            if (!uUpdate) {
                uUpdate = {
                    totalSubmissions: 0,
                    acceptedSubmissions: 0,
                    acceptedEasy: 0,
                    totalEasy: 0,
                    acceptedMedium: 0,
                    totalMedium: 0,
                    acceptedHard: 0,
                    totalHard: 0,
                    duplicateTotalSubmissions: 0,
                    duplicateAcceptedSubmissions: 0,
                    duplicateAcceptedEasy: 0,
                    duplicateTotalEasy: 0,
                    duplicateAcceptedMedium: 0,
                    duplicateTotalMedium: 0,
                    duplicateAcceptedHard: 0,
                    duplicateTotalHard: 0,
                    activeDays: 0,
                    currentStreak: 0,
                    solvedProblems: new Set(state.solvedProblems),
                    skills: new Set(state.skills)
                };
                userUpdates.set(userId, uUpdate);
            }

            for (const obj of userJobs) {
                if (obj.runnerType === 'submit') {
                    const submitStatus = obj.status.includes('Accepted') ? 'Accepted'
                        : obj.status.includes('Wrong Answer') ? 'Wrong Answer'
                        : obj.status.includes('Compilation Error') ? 'Compilation Error'
                        : obj.status.includes('Runtime Error') ? 'Runtime Error'
                        : obj.status.includes('TLE') ? 'Time Limit Reached'
                        : 'Unknown';

                    const submissionDate = new Date(obj.submissionTime);
                    const today = new Date(Date.UTC(submissionDate.getUTCFullYear(), submissionDate.getUTCMonth(), submissionDate.getUTCDate()));
                    const firstDayOfMonth = new Date(Date.UTC(submissionDate.getUTCFullYear(), submissionDate.getUTCMonth(), 1));

                    // Track MonthlyActivity
                    const monthlyKey = `${userId}_${firstDayOfMonth.toISOString()}`;
                    monthlyActivities.add(monthlyKey);

                    // Track DailyActivity
                    const daKey = `${userId}_${today.toISOString()}`;
                    let daUpdate = dailyActivityUpdates.get(daKey);
                    if (!daUpdate) {
                        const initialAccepted = state.dailyActivities.get(today.toISOString()) ?? null;
                        daUpdate = {
                            userId,
                            date: today,
                            month: firstDayOfMonth,
                            totalSubmissions: 0,
                            acceptedSubmissions: 0,
                            dbAcceptedSubmissions: initialAccepted ?? 0,
                            accumulatedAcceptedSubmissions: 0,
                            exists: initialAccepted !== null
                        };
                        dailyActivityUpdates.set(daKey, daUpdate);
                    }

                    const currentAcceptedCount = daUpdate.dbAcceptedSubmissions + daUpdate.accumulatedAcceptedSubmissions;
                    const increaseStreak = submitStatus === 'Accepted' && currentAcceptedCount === 0;

                    if (increaseStreak) {
                        notifications.push({
                            userId: obj.userId,
                            message: 'Successfully Completed Daily Challenge'
                        });
                        uUpdate.activeDays += 1;
                        uUpdate.currentStreak += 1;
                    }

                    // Update daily activity counts
                    daUpdate.totalSubmissions += 1;
                    if (submitStatus === 'Accepted') {
                        daUpdate.acceptedSubmissions += 1;
                        daUpdate.accumulatedAcceptedSubmissions += 1;
                    }

                    // Track Submission
                    submissions.push({
                        userId: obj.userId,
                        problemURL: obj.problemURL,
                        code: obj.code,
                        language: obj.language,
                        status: submitStatus,
                        submittedAt: new Date(obj.submissionTime),
                        today: today
                    });

                    // Track Problem updates
                    let probUpdate = problemUpdates.get(obj.problemURL);
                    if (!probUpdate) {
                        probUpdate = { totalSubmissions: 0, acceptedSubmissions: 0 };
                        problemUpdates.set(obj.problemURL, probUpdate);
                    }
                    probUpdate.totalSubmissions += 1;
                    if (submitStatus === 'Accepted') {
                        probUpdate.acceptedSubmissions += 1;
                    }

                    // User stats updates
                    const alreadySolved = uUpdate.solvedProblems.has(obj.problemURL);

                    // Parse skills/topics safely
                    let topicsArray: string[] = [];
                    if (obj.topics) {
                        if (Array.isArray(obj.topics)) {
                            topicsArray = obj.topics;
                        } else if (typeof obj.topics === 'string') {
                            try {
                                topicsArray = JSON.parse(obj.topics);
                            } catch {
                                topicsArray = obj.topics.split(',').map(s => s.trim()).filter(Boolean);
                            }
                        }
                    }
                    topicsArray.forEach(t => uUpdate!.skills.add(t));

                    if (submitStatus === 'Accepted') {
                        if (alreadySolved) {
                            if (obj.difficulty === 'Easy') {
                                uUpdate.duplicateTotalSubmissions += 1;
                                uUpdate.duplicateAcceptedSubmissions += 1;
                                uUpdate.duplicateAcceptedEasy += 1;
                                uUpdate.duplicateTotalEasy += 1;
                            } else if (obj.difficulty === 'Medium') {
                                uUpdate.duplicateTotalSubmissions += 1;
                                uUpdate.duplicateAcceptedSubmissions += 1;
                                uUpdate.duplicateAcceptedMedium += 1;
                                uUpdate.duplicateTotalMedium += 1;
                            } else if (obj.difficulty === 'Hard') {
                                uUpdate.duplicateTotalSubmissions += 1;
                                uUpdate.duplicateAcceptedSubmissions += 1;
                                uUpdate.duplicateAcceptedHard += 1;
                                uUpdate.duplicateTotalHard += 1;
                            }
                        } else {
                            uUpdate.solvedProblems.add(obj.problemURL);
                            if (obj.difficulty === 'Easy') {
                                uUpdate.totalSubmissions += 1;
                                uUpdate.acceptedSubmissions += 1;
                                uUpdate.acceptedEasy += 1;
                                uUpdate.totalEasy += 1;
                            } else if (obj.difficulty === 'Medium') {
                                uUpdate.totalSubmissions += 1;
                                uUpdate.acceptedSubmissions += 1;
                                uUpdate.acceptedMedium += 1;
                                uUpdate.totalMedium += 1;
                            } else if (obj.difficulty === 'Hard') {
                                uUpdate.totalSubmissions += 1;
                                uUpdate.acceptedSubmissions += 1;
                                uUpdate.acceptedHard += 1;
                                uUpdate.totalHard += 1;
                            }
                        }
                    } else {
                        if (obj.difficulty === 'Easy') {
                            uUpdate.totalSubmissions += 1;
                            uUpdate.totalEasy += 1;
                        } else if (obj.difficulty === 'Medium') {
                            uUpdate.totalSubmissions += 1;
                            uUpdate.totalMedium += 1;
                        } else if (obj.difficulty === 'Hard') {
                            uUpdate.totalSubmissions += 1;
                            uUpdate.totalHard += 1;
                        }
                    }
                }
            }
        }

        // Build single transactional SQL command
        const qb = new SQLCTETransactionBuilder();

        // 1. MonthlyActivity Upserts
        for (const mKey of monthlyActivities) {
            const [userId, monthISO] = mKey.split('_');
            if (userId && monthISO) {
                qb.add(
                    `INSERT INTO "MonthlyActivity" ("userId", "date")
                     VALUES (?, ?)
                     ON CONFLICT ("userId", "date") DO NOTHING`,
                    [userId, new Date(monthISO)]
                );
            }
        }

        // 2. DailyActivity Upserts
        for (const [_, da] of dailyActivityUpdates) {
            qb.add(
                `INSERT INTO "DailyActivity" ("userId", "date", "totalSubmissions", "acceptedSubmissions", "month")
                 VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT ("userId", "date") DO UPDATE
                 SET 
                     "totalSubmissions" = "DailyActivity"."totalSubmissions" + EXCLUDED."totalSubmissions",
                     "acceptedSubmissions" = "DailyActivity"."acceptedSubmissions" + EXCLUDED."acceptedSubmissions"`,
                [da.userId, da.date, da.totalSubmissions, da.acceptedSubmissions, da.month]
            );
        }

        // 3. Notification Creations
        for (const notif of notifications) {
            qb.add(
                `INSERT INTO "Notification" ("id", "userId", "message", "createdAt")
                 VALUES (?, ?, ?, ?)`,
                [crypto.randomUUID(), notif.userId, notif.message, new Date()]
            );
        }

        // 4. Submission Insertions
        for (const sub of submissions) {
            qb.add(
                `INSERT INTO "Submission" ("id", "userId", "problemURL", "code", "language", "status", "submittedAt", "today")
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    crypto.randomUUID(),
                    sub.userId,
                    sub.problemURL,
                    sub.code,
                    sub.language,
                    sub.status,
                    sub.submittedAt,
                    sub.today
                ]
            );
        }

        // 5. Problem Updates
        for (const [problemURL, pu] of problemUpdates) {
            qb.add(
                `UPDATE "Problem"
                 SET 
                     "acceptedSubmissions" = "acceptedSubmissions" + ?,
                     "totalSubmissions" = "totalSubmissions" + ?
                 WHERE "problemURL" = ?`,
                [pu.acceptedSubmissions, pu.totalSubmissions, problemURL]
            );
        }

        // 6. User Updates
        for (const [userId, uu] of userUpdates) {
            qb.add(
                `UPDATE "User"
                 SET 
                     "totalSubmissions" = "totalSubmissions" + ?,
                     "acceptedSubmissions" = "acceptedSubmissions" + ?,
                     "acceptedEasy" = "acceptedEasy" + ?,
                     "totalEasy" = "totalEasy" + ?,
                     "acceptedMedium" = "acceptedMedium" + ?,
                     "totalMedium" = "totalMedium" + ?,
                     "acceptedHard" = "acceptedHard" + ?,
                     "totalHard" = "totalHard" + ?,
                     "duplicateTotalSubmissions" = "duplicateTotalSubmissions" + ?,
                     "duplicateAcceptedSubmissions" = "duplicateAcceptedSubmissions" + ?,
                     "duplicateAcceptedEasy" = "duplicateAcceptedEasy" + ?,
                     "duplicateTotalEasy" = "duplicateTotalEasy" + ?,
                     "duplicateAcceptedMedium" = "duplicateAcceptedMedium" + ?,
                     "duplicateTotalMedium" = "duplicateTotalMedium" + ?,
                     "duplicateAcceptedHard" = "duplicateAcceptedHard" + ?,
                     "duplicateTotalHard" = "duplicateTotalHard" + ?,
                     "activeDays" = "activeDays" + ?,
                     "currentStreak" = "currentStreak" + ?,
                     "solvedProblems" = ?::text[],
                     "skills" = ?::text[]
                 WHERE id = ?`,
                [
                    uu.totalSubmissions,
                    uu.acceptedSubmissions,
                    uu.acceptedEasy,
                    uu.totalEasy,
                    uu.acceptedMedium,
                    uu.totalMedium,
                    uu.acceptedHard,
                    uu.totalHard,
                    uu.duplicateTotalSubmissions,
                    uu.duplicateAcceptedSubmissions,
                    uu.duplicateAcceptedEasy,
                    uu.duplicateTotalEasy,
                    uu.duplicateAcceptedMedium,
                    uu.duplicateTotalMedium,
                    uu.duplicateAcceptedHard,
                    uu.duplicateTotalHard,
                    uu.activeDays,
                    uu.currentStreak,
                    Array.from(uu.solvedProblems),
                    Array.from(uu.skills),
                    userId
                ]
            );
        }

        // Execute transaction
        const tx = qb.build();
        if (tx.values.length > 0) {
            console.log(`Executing transaction with ${tx.values.length} parameters`);
        }
        if (tx.values.length > 0) {
            await prisma.$executeRawUnsafe(tx.text, ...tx.values);
            const obj = JSON.stringify({ query: tx.text, params: tx.values });
            console.log(obj);
        }

        console.log(`Executed transaction with ${tx.values.length} parameters`);


    } catch (error) {
        console.error("Error in batch processor:", error);
    }
}