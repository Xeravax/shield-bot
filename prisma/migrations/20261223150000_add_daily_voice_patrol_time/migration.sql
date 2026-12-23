-- CreateTable
CREATE TABLE `VoicePatrolDailyTime` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `guildId` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `day` DATE NOT NULL,
    `totalMs` BIGINT NOT NULL DEFAULT 0,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `VoicePatrolDailyTime_guild_day_idx`(`guildId`, `day`),
    INDEX `VoicePatrolDailyTime_user_idx`(`userId`),
    UNIQUE INDEX `VoicePatrolDailyTime_guild_user_day_unique`(`guildId`, `userId`, `day`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `VoicePatrolDailyTime` ADD CONSTRAINT `VoicePatrolDailyTime_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`discordId`) ON DELETE CASCADE ON UPDATE CASCADE;
