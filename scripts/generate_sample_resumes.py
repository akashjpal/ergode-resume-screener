"""Generate synthetic sample resume PDFs for demo/E2E use (plan Step 5.3).

Run inside the project Docker image (has PyMuPDF in the worker venv):

    docker run --rm -v "<repo>\\sample-resumes:/out" -v "<repo>\\scripts:/scripts" ^
        -e OUT_DIR=/out ergode-resume-screener python /scripts/generate_sample_resumes.py

Output: sample-resumes/*.pdf - purely fictional people, safe to upload.
"""
import os

import fitz  # PyMuPDF

# Output directory: OUT_DIR env override, else <repo>/sample-resumes
OUT_DIR = os.environ.get(
    "OUT_DIR",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "sample-resumes"),
)

RESUMES = {
    "alice_novak_python_backend.pdf": {
        "title": "Alice Novak - Senior Backend Engineer",
        "body": """ALICE NOVAK
Email: [EMAIL] | Phone: +1 [PHONE]
Location: Berlin, Germany | LinkedIn: linkedin.com/in/alice-novak-example
GitHub: github.com/alice-novak-example

SUMMARY
Senior backend engineer with 7 years of experience building Python
services, PostgreSQL data models and containerized deployments.

SKILLS
- Python (expert): asyncio, FastAPI, Flask, pytest
- PostgreSQL (expert): schema design, query tuning, migrations
- Docker (advanced): multi-stage builds, docker compose
- REST APIs (advanced): OpenAPI, versioning, rate limiting
- Redis, Celery, Linux

EXPERIENCE
Senior Backend Engineer - Datawis GmbH, Berlin | 2020-03 - present
- Designed a multi-tenant FastAPI platform serving 40M requests/month.
- Cut p95 latency 38% by redesigning PostgreSQL indexes and queries.
- Containerized 12 services with Docker; owned CI/CD pipelines.

Backend Engineer - Cloudline Software, Prague | 2017-06 - 2020-02
- Built REST APIs in Flask and Python 3; introduced OpenAPI docs.
- Wrote a Celery-based billing pipeline with idempotent retries.

EDUCATION
MSc Computer Science, Charles University, Prague - 2017

"I believe in boring technology and measurable outcomes."
""",
    },
    "ben_ortiz_frontend.pdf": {
        "title": "Ben Ortiz - Frontend Engineer",
        "body": """BEN ORTIZ
Email: [EMAIL] | Phone: +1 [PHONE]
Location: Austin, TX | Portfolio: ben-ortiz.example.dev

SUMMARY
Frontend engineer with 3 years of experience shipping Angular and
TypeScript applications with a strong eye for CSS polish.

SKILLS
- Angular (advanced): standalone components, RxJS, signals
- TypeScript (advanced): strict mode, generics
- CSS (advanced): SCSS, design tokens, responsive layouts
- Testing: Jest, Cypress
- REST API integration, accessibility (WCAG AA)

EXPERIENCE
Frontend Engineer - BrightApps, Austin | 2022-01 - present
- Rebuilt the customer portal in Angular 17 standalone components.
- Introduced a design-token SCSS system adopted by 3 teams.
- Improved Lighthouse accessibility score from 71 to 98.

Junior Web Developer - PixelForge, Austin | 2021-06 - 2021-12
- Built marketing sites and internal dashboards with TypeScript.

EDUCATION
BSc Computer Science, UT Austin - 2021
""",
    },
    "chen_wei_data_engineer.pdf": {
        "title": "Chen Wei - Data Engineer",
        "body": """CHEN WEI
Email: [EMAIL] | Phone: +1 [PHONE]
Location: Singapore

SUMMARY
Data engineer with 6 years of experience in batch pipelines, Spark
and warehouse modelling. Strong SQL, moderate Python.

SKILLS
- SQL (expert): window functions, performance tuning
- Python (intermediate): pandas, Airflow DAGs
- Spark, Kafka, dbt
- AWS: S3, Glue, Redshift
- No container experience

EXPERIENCE
Data Engineer - Megamart Digital, Singapore | 2019-08 - present
- Own 60+ Airflow pipelines feeding the Redshift warehouse.
- Migrated legacy ETL to dbt models with automated tests.

Analytics Engineer - FinPay, Singapore | 2017-01 - 2019-07
- Built SQL metric layer used across finance and growth teams.

EDUCATION
BSc Statistics, NUS - 2016
""",
    },
    "dana_haddad_junior_backend.pdf": {
        "title": "Dana Haddad - Junior Backend Engineer",
        "body": """DANA HADDAD
Email: [EMAIL] | Phone: +1 [PHONE]
Location: Amman, Jordan | GitHub: github.com/dana-haddad-example

SUMMARY
Junior backend developer with 1 year of professional experience,
looking to grow in a Python product team.

SKILLS
- Python (comfortable): Flask, basic asyncio
- PostgreSQL (basic): simple schemas, CRUD
- Git, Linux basics
- Some exposure to Docker Desktop for local development

EXPERIENCE
Junior Developer - Siteworx Digital, Amman | 2023-09 - present
- Maintained internal Flask tools and SQL reports.
- Fixed bugs across a small Django CRUD application.

INTERNSHIP - Zarat Tech, Amman | 2023-02 - 2023-08
- Wrote unit tests for a logistics API in Python.

EDUCATION
BSc Software Engineering, University of Jordan - 2023
""",
    },
}


def build_pdf(path: str, title: str, body: str) -> None:
    doc = fitz.open()
    page = doc.new_page()  # A4 default
    rect = fitz.Rect(56, 56, page.rect.width - 56, page.rect.height - 56)
    page.insert_textbox(rect, f"{title}\n{'=' * len(title)}\n\n{body}",
                        fontname="cour", fontsize=9)
    doc.save(path)
    doc.close()


for filename, spec in RESUMES.items():
    build_pdf(os.path.join(OUT_DIR, filename), spec["title"], spec["body"])
    print(f"wrote {filename}")
print(f"{len(RESUMES)} sample resumes generated in {OUT_DIR}")
