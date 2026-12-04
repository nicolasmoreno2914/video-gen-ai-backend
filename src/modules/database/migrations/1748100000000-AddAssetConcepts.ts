import { MigrationInterface, QueryRunner } from 'typeorm';

/** Biblioteca de conceptos 3D (stage3d, fase 1) y créditos de los modelos usados en cada video. */
export class AddAssetConcepts1748100000000 implements MigrationInterface {
  name = 'AddAssetConcepts1748100000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE IF NOT EXISTS asset_concepts (
      key VARCHAR(60) PRIMARY KEY,
      label_es VARCHAR(120) NOT NULL,
      query_en VARCHAR(200) NOT NULL,
      status VARCHAR(20) NOT NULL,
      source VARCHAR(20) NULL,
      source_id VARCHAR(120) NULL,
      license VARCHAR(40) NULL,
      author VARCHAR(200) NULL,
      title VARCHAR(200) NULL,
      url VARCHAR(500) NULL,
      mesh_path VARCHAR(500) NULL,
      anatomy BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMP NOT NULL DEFAULT now(),
      updated_at TIMESTAMP NOT NULL DEFAULT now()
    )`);
    await queryRunner.query(`ALTER TABLE video_jobs ADD COLUMN IF NOT EXISTS stage3d_credits JSONB NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE video_jobs DROP COLUMN IF EXISTS stage3d_credits`);
    await queryRunner.query(`DROP TABLE IF EXISTS asset_concepts`);
  }
}
