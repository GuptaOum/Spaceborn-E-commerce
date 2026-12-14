FROM python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016 AS build
WORKDIR /app
ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
COPY services/copilot/requirements.lock ./requirements.lock
RUN python -m venv /venv && /venv/bin/pip install -r requirements.lock

FROM python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016
WORKDIR /app
# uvicorn reads UVICORN_*: AgentCore needs port 8080 and one worker, set on the runtime (terraform/agentcore.tf).
ENV PATH=/venv/bin:$PATH PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 UVICORN_PORT=8000 UVICORN_WORKERS=2
COPY --from=build /venv /venv
COPY services/copilot/app ./app
RUN useradd --system --uid 10001 copilot
USER copilot
EXPOSE 8000 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s CMD python -c "import os,urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:'+os.environ['UVICORN_PORT']+'/ping', timeout=2).status == 200 else 1)"
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--timeout-graceful-shutdown", "20"]
