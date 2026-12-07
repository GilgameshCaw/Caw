# Elasticsearch Integration for CAW Protocol

## Overview

This document explains how Elasticsearch has been integrated into the CAW Protocol to provide scalable search and notification functionality.

## Benefits of Elasticsearch

1. **Performance**: Sub-second search across millions of documents
2. **Scalability**: Horizontal scaling through sharding
3. **Advanced Search**: Fuzzy matching, relevance scoring, and full-text search
4. **Aggregations**: Efficient grouping for notifications ("X and 24 others liked your post")
5. **Real-time**: Near real-time indexing and search

## Quick Start

### 1. Start Elasticsearch with Docker

```bash
# Start Elasticsearch and Kibana
docker-compose -f docker-compose.elasticsearch.yml up -d

# Check if Elasticsearch is running
curl http://localhost:9200/_cluster/health

# Access Kibana UI (optional)
open http://localhost:5601
```

### 2. Environment Variables

Add to your `.env` file:

```env
ELASTICSEARCH_NODE=http://localhost:9200
# Optional: Add API key if using authentication
# ELASTICSEARCH_API_KEY=your-api-key-here
# Optional: Configure an index prefix for this CAW instance
# ES_INDEX_PREFIX=your-instance-prefix
```

Use a distinct effective index prefix when multiple independent CAW instances share the same Elasticsearch cluster. Different configured prefixes can normalize to the same value. Verify the effective index names and ensure that they are not shared by independent instances before performing maintenance.

The Elasticsearch command examples in this guide assume a local endpoint without authentication. Adapt the endpoint, TLS settings, and authentication to your deployment.

### 3. Initialize and Sync Data

The Elasticsearch service initializes automatically when the CAW application starts and starts synchronization after successful initialization.

If Elasticsearch is unavailable at application startup, the CAW application retries the connection every 30 seconds. The retry limit is set to five, but attempts can overlap when Elasticsearch responds slowly. In testing, a sixth attempt started while earlier attempts were still pending. If a retry succeeds and index initialization completes, synchronization can start automatically. If retries stop while Elasticsearch is unavailable, restart the CAW application once Elasticsearch is available.

If the connection recovers but synchronization does not start, check the CAW application logs for an index initialization error. An initialization failure can stop further connection retries before synchronization begins. Resolve the cause of the error, then restart the CAW application.

Do not assume that a connection interruption after successful initialization will always trigger another full synchronization. After recovery, check the application logs and index contents. If data is missing, an administrator can request a manual synchronization.

#### Manual synchronization

Send an authenticated request to:

```http
POST /api/search/sync
```

This endpoint requires an authenticated administrator session via the CAW session cookie or the legacy `x-session-token` header. Regular users and moderators are not authorized to trigger synchronization. The endpoint returns HTTP 503 when the service reports Elasticsearch as unavailable.

The synchronization runs in the background. A successful HTTP response does not by itself confirm that indexing has completed. Monitor the application logs for synchronization progress and errors, and verify the resulting indices.

## Architecture

### Indices

1. **caws**: Stores all caw documents with content, hashtags, mentions
2. **notifications**: Stores notifications with grouping keys
3. **users**: Stores user profiles for search

These are the logical index names. The actual index names depend on the configured `ES_INDEX_PREFIX` after normalization. Different configured prefixes can normalize to the same value.

Before querying, monitoring, or rebuilding indices, confirm the effective configuration of the target CAW instance and inspect the index names in Elasticsearch:

```bash
curl http://localhost:9200/_cat/indices?v
```

Use the exact index names belonging to the intended CAW instance.

### Data Flow

```
PostgreSQL (Source of Truth)
    ↓
Action Handlers / Services
    ↓
Elasticsearch (Search Index)
    ↓
API Routes (with fallback to PostgreSQL)
```

### Hybrid Approach

- **PostgreSQL**: Remains the source of truth for all data
- **Elasticsearch**: Used for search and aggregations
- **Fallback**: If ES is unavailable, system falls back to PostgreSQL

## Features Implemented

### 1. Search Enhancement

- **Fuzzy Search**: Handles typos and variations
- **Multi-field Search**: Searches across content, usernames, hashtags
- **Relevance Scoring**: Returns most relevant results first
- **Highlighting**: Shows matched terms in context

### 2. Notification Grouping

- **Efficient Aggregation**: Groups similar notifications at query time
- **Scalable**: Handles millions of notifications efficiently
- **Real-time Updates**: Near instant notification indexing

### 3. Trending Hashtags

- **Time-based Aggregations**: Get trending hashtags for any time range
- **Efficient Counting**: No database table scans required

## API Endpoints

All existing endpoints continue to work with ES enhancements:

- `GET /api/search`: Now uses ES with PostgreSQL fallback
- `GET /api/notifications`: Uses ES aggregations for grouping
- `GET /api/hashtags/trending`: Uses ES for efficient trending calculation
- `POST /api/search/sync`: Administrator-only endpoint for triggering background synchronization

## Monitoring

### Check Elasticsearch Health

Replace `YOUR_CAWS_INDEX` with the exact caws index name for your CAW instance.

```bash
# Cluster health
curl http://localhost:9200/_cluster/health?pretty

# List indices
curl http://localhost:9200/_cat/indices?v

# Index stats
curl http://localhost:9200/YOUR_CAWS_INDEX/_stats?pretty

# Count documents
curl http://localhost:9200/YOUR_CAWS_INDEX/_count?pretty
```

### Using Kibana

1. Open Kibana: http://localhost:5601
2. Go to Dev Tools
3. Replace `YOUR_CAWS_INDEX` with the exact index name and run queries:

```json
// Search for caws
GET /YOUR_CAWS_INDEX/_search
{
  "query": {
    "match": {
      "content": "blockchain"
    }
  }
}

// Get trending hashtags
GET /YOUR_CAWS_INDEX/_search
{
  "size": 0,
  "aggs": {
    "trending": {
      "terms": {
        "field": "hashtags",
        "size": 10
      }
    }
  }
}
```

## Maintenance

### Reindex Data

If indexed data is missing, first consider manual synchronization through the administrator-only endpoint described above. Deleting indices is not required for routine synchronization.

If a full index rebuild is necessary, plan a maintenance window. Search and other Elasticsearch-backed functionality may be affected until synchronization completes.

Before rebuilding:

1. Verify that a usable PostgreSQL backup is available. PostgreSQL remains the source of truth.
2. Confirm the Elasticsearch endpoint, PostgreSQL database, and effective `ES_INDEX_PREFIX` of the target CAW instance.
3. List the indices and identify the exact caws, notifications, and users index names belonging exclusively to that instance. Check the effective configuration of other instances sharing the cluster to rule out normalized prefix collisions. If exclusive ownership cannot be established, do not proceed with deletion.
4. Stop the target CAW application and ensure no other process is writing to those indices. Other independent CAW instances using separate indices do not need to be stopped.

```bash
# Review the existing index names
curl http://localhost:9200/_cat/indices?v
```

**Warning:** Deleting an Elasticsearch index is destructive. Never use wildcard deletion or `_all` for this procedure. Do not delete indices belonging to another CAW instance.

Only after completing the checks above, replace each placeholder below with its verified exact index name.

```bash
curl -X DELETE http://localhost:9200/YOUR_CAWS_INDEX
curl -X DELETE http://localhost:9200/YOUR_NOTIFICATIONS_INDEX
curl -X DELETE http://localhost:9200/YOUR_USERS_INDEX
```

Check each deletion response before proceeding.

Restart the target CAW application using its normal deployment procedure. Successful startup initialization recreates the required indices and starts synchronization.

Monitor the application logs until synchronization completes. Check the recreated index names, document counts, and representative search results. If synchronization fails or indexed data is missing, investigate the errors and use the administrator-only synchronization endpoint when appropriate.

If the Elasticsearch cluster is shared, also confirm that the other instances' indices remain unaffected.

### Backup

```bash
# Create snapshot repository
curl -X PUT http://localhost:9200/_snapshot/backup -H 'Content-Type: application/json' -d '{
  "type": "fs",
  "settings": {
    "location": "/usr/share/elasticsearch/backup"
  }
}'

# Create snapshot
curl -X PUT http://localhost:9200/_snapshot/backup/snapshot_1?wait_for_completion=true
```

## Performance Tips

1. **Indexing**: Use bulk operations for large imports
2. **Searching**: Use filters instead of queries when possible
3. **Aggregations**: Limit bucket size for better performance
4. **Sharding**: Adjust shard count based on data volume

## Troubleshooting

### Elasticsearch Won't Start

```bash
# Check Docker logs
docker-compose -f docker-compose.elasticsearch.yml logs elasticsearch

# Common fix: Increase Docker memory allocation
```

### Slow Searches

1. Check index mapping: `curl http://localhost:9200/YOUR_CAWS_INDEX/_mapping?pretty` (replace the placeholder with the exact index name)
2. Analyze query performance: Add `"profile": true` to search requests
3. Check cluster health: `curl http://localhost:9200/_cluster/health?pretty`

### Data Not Syncing

1. Check API logs for indexing errors
2. Verify ES connection: `curl http://localhost:9200`
3. Check the configured `ES_INDEX_PREFIX` and actual index names: `curl http://localhost:9200/_cat/indices?v`
4. If Elasticsearch was unavailable at application startup, check whether initialization and automatic synchronization have completed after recovery. If the five startup retries have been exhausted, restart the CAW application after confirming Elasticsearch is available.
5. If Elasticsearch recovered from an interruption during normal operation, check for missing indexed data rather than assuming that a full synchronization has occurred.
6. If necessary, request manual synchronization through the administrator-only `POST /api/search/sync` endpoint.
7. Monitor the background synchronization logs and verify the resulting index contents.

## Future Enhancements

1. **Percolator Queries**: Real-time notification matching
2. **Machine Learning**: Anomaly detection for spam/abuse
3. **Geo Queries**: Location-based search
4. **Graph Exploration**: Social network analysis
5. **Vector Search**: Semantic search capabilities

## Resources

- [Elasticsearch Documentation](https://www.elastic.co/guide/en/elasticsearch/reference/current/index.html)
- [Node.js Client](https://www.elastic.co/guide/en/elasticsearch/client/javascript-api/current/index.html)
- [Query DSL](https://www.elastic.co/guide/en/elasticsearch/reference/current/query-dsl.html)
