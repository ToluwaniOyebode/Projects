FROM python:3.12-slim
WORKDIR /app
COPY marketsentry ./marketsentry
COPY static ./static
COPY server.py ./
RUN useradd --create-home app && chown -R app /app
USER app
EXPOSE 8110
CMD ["python", "server.py", "--host", "0.0.0.0", "--port", "8110", "--db", "/app/marketsentry.sqlite3"]
