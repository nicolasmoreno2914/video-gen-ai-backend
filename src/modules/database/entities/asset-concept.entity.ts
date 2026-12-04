import { Column, CreateDateColumn, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

/**
 * Biblioteca de conceptos 3D (docs/video3d/BIBLIOTECA.md): un concepto ("blood_pressure_monitor") apunta a una
 * malla ya convertida al estilo del motor y aprobada por la revisión visual. Se resuelve una vez y se reutiliza
 * en todos los videos. status 'none' = se buscó y no se encontró nada bueno (se vuelve a intentar después de
 * un tiempo; mientras tanto la escena usa una tarjeta con ilustración).
 */
@Entity('asset_concepts')
export class AssetConcept {
  @PrimaryColumn({ type: 'varchar', length: 60 })
  key!: string;

  @Column({ type: 'varchar', length: 120 })
  label_es!: string;

  @Column({ type: 'varchar', length: 200 })
  query_en!: string;

  /** 'approved' | 'none' */
  @Column({ type: 'varchar', length: 20 })
  status!: string;

  /** 'objaverse' | 'bodyparts3d' | 'generated' */
  @Column({ type: 'varchar', length: 20, nullable: true })
  source!: string | null;

  @Column({ type: 'varchar', length: 120, nullable: true })
  source_id!: string | null;

  @Column({ type: 'varchar', length: 40, nullable: true })
  license!: string | null;

  @Column({ type: 'varchar', length: 200, nullable: true })
  author!: string | null;

  @Column({ type: 'varchar', length: 200, nullable: true })
  title!: string | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  url!: string | null;

  /** Archivo JSON de la malla (formato S3D) en el almacenamiento del servidor. */
  @Column({ type: 'varchar', length: 500, nullable: true })
  mesh_path!: string | null;

  /** Anatomía: solo de fuentes curadas (BodyParts3D). */
  @Column({ type: 'boolean', default: false })
  anatomy!: boolean;

  @CreateDateColumn()
  created_at!: Date;

  @UpdateDateColumn()
  updated_at!: Date;
}
