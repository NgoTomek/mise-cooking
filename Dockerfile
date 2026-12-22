FROM python:3.14-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PORT=8080
WORKDIR /app
COPY requirements.lock.txt ./
RUN pip install --no-cache-dir -r requirements.lock.txt \
    && useradd --uid 10001 --create-home mise
COPY *.py ./
COPY data/recipes.json ./data/recipes.json
COPY web/ ./web/
RUN chown -R mise:mise /app
USER mise
EXPOSE 8080
CMD ["python", "run_cloud.py"]
