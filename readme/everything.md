# FHIR $everything endpoint

The FHIR server supports the $everything endpoint of the FHIR specification (https://www.hl7.org/fhir/resource-operation-graph.html). This operation is used to retrieve all resources related to the provided resource. The $everything operation internally uses graphs to fetch or delete all the resources. Here are the graphs that $everything uses underneath: https://github.com/icanbwell/fhir-server/tree/main/src/graphs

Note - If loading the result of each resource for $everything to node.js takes more than the specified time in MONGO_TIMEOUT (default 2 mins), a error is returned.

It is mandatory to provide `id` either in search query parameter or in path parameter.
For example:

-   <base_url>/4_0_0/Practitioner/<pract1>/$everything
-   <base_url>/4_0_0/Practitioner/$everything?id=<pract1>

Sample $everything result for Practitioner

```
{
  "entry": [
    {
      "id": "pract1",
      "resource": {
        "resourceType": "Practitioner",
        "id": "pract1"
        // <rest of resource fields>
      }
    },
    {
      "id": "practRole1",
      "resource": {
        "resourceType": "PractitionerRole",
        "id": "practRole1"
        // <rest of resource fields>
      }
    },
    {
      "id": "org1",
      "resource": {
        "resourceType": "Organization",
        "id": "org1"
        // <rest of resource fields>
      }
    },
    {
      "id": "loc1",
      "resource": {
        "resourceType": "Location",
        "id": "loc1"
        // <rest of resource fields>
      }
    },
    {
      "id": "healthcareService1",
      "resource": {
        "resourceType": "HealthcareService",
        "id": "healthcareService1"
        // <rest of resource fields>
      }
    },
    {
      "id": "insurancePlan1",
      "resource": {
        "resourceType": "InsurancePlan",
        "id": "insurancePlan1"
        // <rest of resource fields>
      }
    }
    // rest of resources
  ],
  "resourceType": "Bundle",
  "type": "searchset",
  "timestamp": "2026-01-20T03:31:07.077Z",
  "total": 6,
  "link": [
    {
      "relation": "self",
      "url": "<base_url>/4_0_0/Practitioner/pract1/$everything"
    }
  ]
}
```

## Resources supported by $everything

### Practitioner

URL: <base_url>/4_0_0/Practitioner/<practitioner_id>/$everything

Resources returned/deleted:
Practitioner, PractitionerRole, Organization, Location, HealthcareService, InsurancePlan

### Organization

URL: <base_url>/4_0_0/Organization/<organization_id>/$everything

Resources returned/deleted:
Organization, Location, HealthcareService, OrganizationAffiliation

### Slot

URL: <base_url>/4_0_0/Slot/<slot_id>/$everything

Resources returned/deleted:
Slot, Schedule, PractitionerRole, Practitioner

### Person DELETE

NOTE: Details for Person GET $everything: general mechanics in [patientEverything.md](patientEverything.md), Person-specific scoping behavior in [personEverything.md](personEverything.md)

URL: <base_url>/4_0_0/Person/<person_id>/$everything

Resources deleted:
Person, Patient, Account, AdverseEvent, AllergyIntolerance, Appointment, AppointmentResponse, Basic, BodyStructure, CarePlan, CareTeam, ChargeItem, Claim, ClaimResponse, ClinicalImpression, Communication, CommunicationRequest, Composition, Condition, Consent, Contract, Coverage, CoverageEligibilityRequest, CoverageEligibilityResponse, DetectedIssue, Device, DeviceRequest, DeviceUseStatement, DiagnosticReport, DocumentManifest, DocumentReference, Encounter, EnrollmentRequest, EpisodeOfCare, ExplanationOfBenefit, FamilyMemberHistory, Flag, Goal, GuidanceResponse, ImagingStudy, Immunization, ImmunizationEvaluation, ImmunizationRecommendation, Invoice, Linkage, List, MeasureReport, Media, MedicationAdministration, MedicationDispense, MedicationRequest, MedicationStatement, MolecularSequence, NutritionOrder, Observation, PaymentNotice, Procedure, Provenance, QuestionnaireResponse, RelatedPerson, RequestGroup, ResearchSubject, RiskAssessment, Schedule, ServiceRequest, Specimen, Subscription, SubscriptionStatus, SubscriptionTopic, SupplyDelivery, SupplyRequest, Task, VisionPrescription

### Patient DELETE

NOTE: Details for patient GET $everything [patientEverything.md](patientEverything.md)

URL: <base_url>/4_0_0/Patient/<patient_id>/$everything

Resources deleted:
Patient, Account, AdverseEvent, AllergyIntolerance, Appointment, AppointmentResponse, Basic, BodyStructure, CarePlan, CareTeam, ChargeItem, Claim, ClaimResponse, ClinicalImpression, Communication, CommunicationRequest, Composition, Condition, Consent, Contract, Coverage, CoverageEligibilityRequest, CoverageEligibilityResponse, DetectedIssue, Device, DeviceRequest, DeviceUseStatement, DiagnosticReport, DocumentManifest, DocumentReference, Encounter, EnrollmentRequest, EpisodeOfCare, ExplanationOfBenefit, FamilyMemberHistory, Flag, Goal, GuidanceResponse, ImagingStudy, Immunization, ImmunizationEvaluation, ImmunizationRecommendation, Invoice, Linkage, List, MeasureReport, Media, MedicationAdministration, MedicationDispense, MedicationRequest, MedicationStatement, MolecularSequence, NutritionOrder, Observation, PaymentNotice, Person, Procedure, Provenance, QuestionnaireResponse, RelatedPerson, RequestGroup, ResearchSubject, RiskAssessment, Schedule, ServiceRequest, Specimen, Subscription, SubscriptionStatus, SubscriptionTopic, SupplyDelivery, SupplyRequest, Task, VisionPrescription

Person and Patient DELETE $everything do not delete `Group`. A Group lists many patients, so the Group and its roster
are left as they are, including the deleted patient's member entry.

## Patient Resource Not Supported
Currently [BiologicallyDerivedProduct]((https://www.hl7.org/fhir/r4b/BiologicallyDerivedProduct.html)) is not supported in $everything operation as there are no search parameters for this resource.

## Supported search query parameters

### id

It can be used if data related to more than one resource provided needs to be fetched. If `id` search query parameter is passed, then the path parameter is ignored.

For example: <base_url>/4_0_0/Practitioner/$everything?id=prac1,prac2

### contained

By default, the FHIR returns all the related resources in the top level bundle.  
However if you pass the `contained` search query parameter then the FHIR server will put the related resources in a `contained` field under each resource.

For example: <base_url>/4_0_0/Practitioner/\<prac1>/$everything?contained=true

```
{
  "entry": [
    {
      "id": "pract1",
      "resource": {
        "resourceType": "Practitioner",
        "id": "pract1"
        // <rest of resource fields>
        "contained": [
          {
            "id": "practRole1",
            "resource": {
              "resourceType": "PractitionerRole",
              "id": "practRole1"
              // <rest of resource fields>
            }
          },
          {
            "id": "org1",
            "resource": {
              "resourceType": "Organization",
              "id": "org1"
              // <rest of resource fields>
            }
          },
          {
            "id": "loc1",
            "resource": {
              "resourceType": "Location",
              "id": "loc1"
              // <rest of resource fields>
            }
          },
          {
            "id": "healthcareService1",
            "resource": {
              "resourceType": "HealthcareService",
              "id": "healthcareService1"
              // <rest of resource fields>
            }
          },
          {
            "id": "insurancePlan1",
            "resource": {
              "resourceType": "InsurancePlan",
              "id": "insurancePlan1"
              // <rest of resource fields>
            }
          }
          // rest of resources
        ]
      }
    }
  ],
  "resourceType": "Bundle",
  "type": "searchset",
  "timestamp": "2026-01-20T03:31:07.077Z",
  "total": 6,
  "link": [
    {
      "relation": "self",
      "url": "<base_url>/4_0_0/Practitioner/pract1/$everything?contained=true"
    }
  ]
}
```

### \_debug

The `_debug` parameter is used to get debugging information with the result.

For example: <base_url>/4_0_0/Practitioner/\<pract1>/$everything?\_debug=true

### \_explain

The `_explain` parameter is used to explain the query made by everything operation. When `_explain` parameter is passed, all resources are not returned but one of each type of resource is returned.

For example: <base_url>/4_0_0/Organization/<organization1>/$everything?\_explain=true

### \_type

This parameter can be used to narrow down the result of resources to the provided list of resources.

For example: <base_url>/4_0_0/Practitioner/\<pract1>/$everything?\_type=Practitioner,Organization

Note:
When `_type` parameter is used then the `contained` parameter is ignored.
