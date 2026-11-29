-- Bot-wide settings that managers change from the team topic: whether new
-- team cards are held (paused) and whether team chat messages are sent
-- without a notification (quiet). Additive: with no rows the bot posts and
-- notifies as before.

-- CreateTable
CREATE TABLE "bot_settings" (
    "key" VARCHAR(64) NOT NULL,
    "value" VARCHAR(256) NOT NULL,

    CONSTRAINT "bot_settings_pkey" PRIMARY KEY ("key")
);
