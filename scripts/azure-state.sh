#!/usr/bin/env bash
set -euo pipefail
# Record only availability and quota state. No settings, request data, application
# logs, account IDs, credentials or raw Azure responses are written to the job log.
for app in cobuddy-customer-api-avinash cobuddy-companion-api-avinash; do
  id="$(az resource list --name "$app" --resource-type Microsoft.Web/sites --query '[0].id' -o tsv --only-show-errors 2>/dev/null || true)"
  if [[ "$id" != /subscriptions/*/resourceGroups/*/providers/Microsoft.Web/sites/"$app" ]]; then
    echo "$app: site metadata unavailable to the deployment identity."
    continue
  fi
  url="https://management.azure.com$id"
  echo "$app:"
  az rest --method get --url "$url?api-version=2024-11-01" --query 'properties.{state:state,enabled:enabled,availability:availabilityState,usage:usageState}' -o json --only-show-errors 2>/dev/null || echo "Site state unavailable."
  az rest --method get --url "$url/usages?api-version=2024-11-01" --only-show-errors 2>/dev/null | python3 -c '
import sys,json
for item in json.load(sys.stdin).get("value", []):
    usage = item.get("properties", item)
    limit, used = usage.get("limit"), usage.get("currentValue")
    if isinstance(limit, (int,float)) and limit>0 and isinstance(used,(int,float)):
        name=usage.get("name",{})
        label=name.get("value","usage") if isinstance(name,dict) else "usage"
        print(f"{label}: {100*used/limit:.1f}%")
' 2>/dev/null || echo "Quota metrics unavailable."
done
