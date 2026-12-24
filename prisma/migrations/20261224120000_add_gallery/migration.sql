-- CreateTable
CREATE TABLE `gallery_items` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `guildId` VARCHAR(191) NOT NULL,
    `ownerId` VARCHAR(191) NULL,
    `uploadedBy` VARCHAR(191) NOT NULL,
    `folder` VARCHAR(191) NOT NULL,
    `fileName` VARCHAR(191) NOT NULL,
    `title` VARCHAR(191) NOT NULL,
    `type` ENUM('IMAGE', 'VIDEO') NOT NULL,
    `slot` INTEGER NOT NULL,
    `bytes` INTEGER NOT NULL,
    `width` INTEGER NOT NULL,
    `height` INTEGER NOT NULL,
    `durationSeconds` INTEGER NULL,
    `blobSha` VARCHAR(191) NOT NULL,
    `thumbSha` VARCHAR(191) NOT NULL,
    `publishedAt` DATETIME(3) NULL,
    `deletedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `gallery_items_guildId_ownerId_idx`(`guildId`, `ownerId`),
    UNIQUE INDEX `gallery_items_guildId_slot_key`(`guildId`, `slot`),
    UNIQUE INDEX `gallery_items_guildId_folder_fileName_key`(`guildId`, `folder`, `fileName`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
