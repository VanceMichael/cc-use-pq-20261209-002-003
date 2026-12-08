import { Conservation, type Assessment } from '../conservation/assessment.js';
import { DeskFault, sameDigest, token } from '../protocol/format.js';
import { decodeSurvey, type DecodedSurvey, type Phase } from '../protocol/survey.js';
import { Catalogue, type LoanStatus } from './catalog.js';
import { CollectionDatabase } from './database.js';

export interface SurveySummary {
  id: string;
  phase: Phase;
  institution: string;
  instrument: string;
  observedAt: number;
  fingerprint: string;
  supplements: string | null;
}

export interface IntakeResult {
  survey: SurveySummary;
  assessment: Assessment | null;
  repeated: boolean;
}

function summary(survey: DecodedSurvey): SurveySummary {
  return {
    id: survey.id,
    phase: survey.phase,
    institution: survey.institution,
    instrument: survey.instrument,
    observedAt: survey.observedAt,
    fingerprint: survey.fingerprint,
    supplements: survey.supplements ?? null,
  };
}

export class Intake {
  constructor(
    private readonly db: CollectionDatabase,
    private readonly catalogue: Catalogue,
    private readonly conservation: Conservation,
  ) {}

  accept(bytes: Buffer): IntakeResult {
    const survey = decodeSurvey(bytes);
    return this.db.write(() => {
      const old = this.db.query.prepare('SELECT packet FROM surveys WHERE id=?').get(survey.id);
      if (old) {
        if (!(old.packet instanceof Uint8Array) || !sameDigest(old.packet, bytes)) {
          throw new DeskFault('conflict', 'survey id already belongs to a different packet');
        }
        const supplements = survey.supplements;
        const assessment = supplements !== undefined ? this.conservation.get(supplements)
          : survey.phase === 'return' ? this.conservation.get(survey.id) : null;
        return { survey: summary(survey), assessment, repeated: true };
      }
      const loan = this.catalogue.loan(survey.objectId);
      this.catalogue.authorizeSurvey(survey, loan);
      const supplements = survey.supplements;
      if (supplements !== undefined) {
        return this.acceptSupplement(survey, supplements, loan, bytes);
      }
      const arrival = this.requireStage(survey, loan);
      this.persist(survey, loan.id, bytes);
      const assessment = arrival ? this.conservation.assess(survey, arrival) : null;
      if (!arrival) {
        this.db.query.prepare("UPDATE objects SET status='held' WHERE id=?").run(loan.id);
      }
      this.db.log(loan.id, survey.phase === 'arrival' ? 'arrival-recorded' : 'return-measured',
        survey.id, survey.observedAt);
      return { survey: summary(survey), assessment, repeated: false };
    });
  }

  private persist(survey: DecodedSurvey, loanId: string, bytes: Buffer): void {
    this.db.query.prepare(`INSERT INTO surveys(id,object_id,institution,instrument,phase,observed_at,
      fingerprint,packet,supplements) VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(survey.id, loanId, survey.institution, survey.instrument, survey.phase,
        survey.observedAt, survey.fingerprint, bytes, survey.supplements ?? null);
    const insert = this.db.query.prepare('INSERT INTO readings VALUES(?,?,?,?)');
    for (const reading of survey.readings) {
      insert.run(survey.id, reading.zone, reading.metric, reading.value);
    }
  }

  private acceptSupplement(
    survey: DecodedSurvey,
    supplements: string,
    loan: LoanStatus,
    bytes: Buffer,
  ): IntakeResult {
    if (loan.status !== 'held') {
      throw new DeskFault('conflict', 'return measurements require a held object');
    }
    const origin = this.db.query.prepare(
      'SELECT object_id,phase,supplements,observed_at FROM surveys WHERE id=?',
    ).get(supplements);
    if (!origin) {
      throw new DeskFault('missing', 'the supplemented survey is not on record');
    }
    if (String(origin.object_id) !== loan.id) {
      throw new DeskFault('conflict', 'supplement refers to a different object');
    }
    if (origin.phase !== 'return' || origin.supplements !== null) {
      throw new DeskFault('conflict', 'supplements must reference a primary return survey');
    }
    if (survey.observedAt <= Number(origin.observed_at)) {
      throw new DeskFault('conflict', 'supplement must follow the original survey');
    }
    const newest = this.db.query.prepare(
      "SELECT observed_at FROM surveys WHERE object_id=? AND phase='return' ORDER BY observed_at DESC LIMIT 1",
    ).get(loan.id);
    if (newest && survey.observedAt <= Number(newest.observed_at)) {
      throw new DeskFault('conflict', 'return measurements must advance the survey timeline');
    }
    this.persist(survey, loan.id, bytes);
    const assessment = this.conservation.applySupplement(survey, supplements);
    this.db.log(loan.id, 'supplement-recorded', survey.id, survey.observedAt);
    return { survey: summary(survey), assessment, repeated: false };
  }

  private requireStage(survey: DecodedSurvey, loan: LoanStatus): string | null {
    if (survey.phase === 'arrival') {
      if (loan.status !== 'expected') {
        throw new DeskFault('conflict', 'arrival has already been recorded');
      }
      return null;
    }
    if (loan.status !== 'held') {
      throw new DeskFault('conflict', 'return measurements require a held object');
    }
    const arrival = this.db.query.prepare("SELECT id,observed_at FROM surveys WHERE object_id=? AND phase='arrival'")
      .get(loan.id);
    if (!arrival || survey.observedAt <= Number(arrival.observed_at)) {
      throw new DeskFault('conflict', 'return measurements must follow the arrival survey');
    }
    const newest = this.db.query.prepare(
      "SELECT observed_at FROM surveys WHERE object_id=? AND phase='return' ORDER BY observed_at DESC LIMIT 1",
    ).get(loan.id);
    if (newest && survey.observedAt <= Number(newest.observed_at)) {
      throw new DeskFault('conflict', 'return measurements must advance the survey timeline');
    }
    return String(arrival.id);
  }

  timeline(objectId: string): SurveySummary[] {
    this.catalogue.loan(objectId);
    return this.db.query.prepare(`SELECT id,phase,institution,instrument,observed_at AS observedAt,
      fingerprint,supplements FROM surveys WHERE object_id=? ORDER BY observed_at,id`)
      .all(objectId) as unknown as SurveySummary[];
  }

  packet(surveyId: string): Buffer {
    token(surveyId, 'survey id');
    const row = this.db.query.prepare('SELECT packet FROM surveys WHERE id=?').get(surveyId);
    if (!row || !(row.packet instanceof Uint8Array)) {
      throw new DeskFault('missing', 'survey packet not found');
    }
    return Buffer.from(row.packet);
  }
}
