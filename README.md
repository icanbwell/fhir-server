![Testcase status](https://github.com/icanbwell/fhir-server/actions/workflows/node.js.yml/badge.svg?branch=main)

![Build Status](https://github.com/icanbwell/fhir-server/actions/workflows/publish_docker.yml/badge.svg)

## Intro

This projects implements the Helix FHIR Server which is a highly scalable FHIR server implementation with real-time data streaming, change event tracking and modern APIs such as GraphQL.

For example:

1. Added support for every FHIR resource
2. Added support for merging data via $merge
3. Added support for $graph endpoint
4. Added support for authentication
5. Added support for checking user/x.x and access/x.x scopes
6. Provides a WebUI to explore the FHIR data using the web browser
7. Support GraphQL access to FHIR resources
8. Added support for all FHIR search parameters
9. Delayed processing for updating history table and creating audit logs to speed up the response to the client.
10. Change events are (optionally) sent to a Kafka queue to enable any client to respond to and also enables realtime streaming.

## Cheat sheet

[Cheatsheet](readme/cheatsheet.md)

## Security

[Security](readme/security.md)

## Optimizing Performance

[Performance](readme/performance.md)

## FHIR GraphDefinition Support (We recommend using graphql below whenever possible instead)

[Graph](readme/graph.md)

## GraphQL Support

[GraphQL](readme/graphql.md)

## GraphQLV2 Support

[GraphQLV2](readme/graphqlV2.md)

## MCP Support

[MCP Endpoint](docs/mcp-endpoint.md)

## Merge functionality

[Merge](readme/merge.md)

## Merge Validation

[Merge Validation Spec](docs/merge-validation-spec.md)

## $everything functionality

[Everything](readme/everything.md)

## Patient $everything

[Patient $everything](readme/patientEverything.md)

## Person $everything

[Person $everything](readme/personEverything.md)

## Patient Data View Control

[Patient Data View Control](readme/patientDataViewControl.md)

## Streaming functionality

[Streaming](readme/streaming.md)

## Bulk Export functionality

[Bulk Export](readme/export.md)

## Bulk Import functionality

[Bulk Import](readme/import.md)

## Proxy Patient

[Proxy Patient](readme/proxyPatient.md)

## Optimistic Concurrency Support
[Optimistic Concurrency](readme/concurrency.md)

## Contributing

[Contributing](CONTRIBUTING.md)

## Status Codes

[Status Codes](readme/statusCodes.md)

## Continous Integration

This project has continuous integration set up so GitHub will automatically run tests on your Pull Requests.

## Building the Docker image and pushing to DockerHub

To deploy this code:

1. Create a new release in GitHub and choose the next available version number as the release name. This builds the docker image and pushes it to DockerHub (public): https://hub.docker.com/repository/docker/imranq2/node-fhir-server-mongo. The b.well-internal image build and environment deploys are handled separately — see _Deploying inside b.well_ below.
2. Once step 1 finishes, you can pull this docker image to wherever you're running the fhir server.

## Deploying inside b.well

Deployment to b.well environments is handled by internal b.well infrastructure, not by
this repository's GitHub Actions. Creating a release here builds and publishes the public
DockerHub image (above); the b.well-internal image build and environment deploys run
separately. (b.well engineers: see the internal deployment runbook.)

## Checking version of deployed fhir server

Go to `/version` to see the version and image you're running.

## Health check

Use `/health` as the url for health check in Kubernetes or other systems

## Kafka Events

The FHIR server can optionally send various Kafka Events
[Kafka Events](readme/kafkaEvents.md)

## Attachment Malware Scanning

The FHIR server can optionally have the attachment bytes of `Binary` and `DocumentReference` writes scanned for malware by the document-scanner service before they are stored. It is off by default and is switched on and off with `ATTACHMENT_SCAN_MODE`.
[Attachment Malware Scanning](readme/attachmentScanning.md)

## ClickHouse Integration

For Groups approaching MongoDB's 16MB document limit, the FHIR server supports event-sourced ClickHouse storage for scalable member queries
[ClickHouse Integration](readme/clickhouse.md)

## Download Patient (or Person or Practioner) Summary
This b.well FHIR server supports the $summary operation for the Patient, Person, and Practitioner resources. This operation allows you to retrieve a summary of a patient's information in a single request.
[download_summary.md](readme/download_summary.md)

## Download Search Results as Microsoft Excel file
In addition to receiving search results in JSON format, you can also download the search results in Microsoft Excel format. To do this, you can use the following URL:
[download_results.md](readme/download_results.md)
