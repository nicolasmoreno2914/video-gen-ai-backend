import { MigrationInterface, QueryRunner } from 'typeorm';

/** Tipo de video (classic/stage3d) y, por escena, el resultado del director 3D y su clip dibujado. */
export class AddStage3dVideoFormat1748000000000 implements MigrationInterface {
  name = 'AddStage3dVideoFormat1748000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE video_jobs ADD COLUMN IF NOT EXISTS video_format VARCHAR(20) NOT NULL DEFAULT 'classic'`);
    await queryRunner.query(`ALTER TABLE video_scenes ADD COLUMN IF NOT EXISTS stage3d JSONB NULL`);
    await queryRunner.query(`ALTER TABLE video_scenes ADD COLUMN IF NOT EXISTS stage3d_clip_url VARCHAR(1000) NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE video_scenes DROP COLUMN IF EXISTS stage3d_clip_url`);
    await queryRunner.query(`ALTER TABLE video_scenes DROP COLUMN IF EXISTS stage3d`);
    await queryRunner.query(`ALTER TABLE video_jobs DROP COLUMN IF EXISTS video_format`);
  }
}
