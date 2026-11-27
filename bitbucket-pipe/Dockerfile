FROM python:3.11-slim

WORKDIR /pipe

RUN pip install --no-cache-dir requests pytest

COPY pipe.py /pipe/pipe.py

ENTRYPOINT ["python", "/pipe/pipe.py"]
