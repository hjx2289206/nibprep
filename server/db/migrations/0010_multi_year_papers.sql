-- target-schema: core
-- Relax papers.exam_year constraint to support multi-year real CET-4 papers.

ALTER TABLE papers DROP CONSTRAINT IF EXISTS papers_exam_year_check;
ALTER TABLE papers ADD CONSTRAINT papers_exam_year_check CHECK (exam_year BETWEEN 2015 AND 2035);
