import mongoose from "mongoose";

export const verifyMongoTransactionSupport = async (dbConnection = mongoose.connection) => {
    const requireTransactions =
        process.env.NODE_ENV === "production" ||
        process.env.REQUIRE_MONGO_TRANSACTIONS === "true";

    const adminDb = dbConnection?.db?.admin?.();
    if (!adminDb) {
        if (requireTransactions) {
            throw new Error("MongoDB admin interface unavailable to verify replica-set transaction support.");
        }
        return { supported: false, reason: "admin_unavailable" };
    }

    let helloResult = null;
    try {
        helloResult = await adminDb.command({ hello: 1 });
    } catch {
        helloResult = await adminDb.command({ isMaster: 1 });
    }

    const supportsTransactions = Boolean(helloResult?.setName) || helloResult?.msg === "isdbgrid";
    if (!supportsTransactions) {
        const msg =
            "MongoDB multi-document ACID transactions require a replica set or mongos cluster (standalone instance detected).";
        if (requireTransactions) {
            throw new Error(msg);
        }
        console.warn(`[AuthDB] Warning: ${msg}`);
        return { supported: false, reason: "standalone", setName: null };
    }

    return {
        supported: true,
        setName: helloResult.setName || null,
        msg: helloResult.msg || null,
    };
};

export const connectDb = async () => {
    try {
        await mongoose.connect(process.env.MONGODB_URL);
        console.log("Auth DB Connected");
    } catch (err) {
        console.error("Error connecting to Auth MongoDB:", err);
        throw err;
    }
};