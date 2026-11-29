"""Preview obsolete public secret removal; pass --apply after a successful release."""
import argparse
import json
from pathlib import Path
import shutil
import subprocess
import sys


def gcloud(*args):
    executable = shutil.which("gcloud.cmd") or shutil.which("gcloud")
    if not executable:
        raise SystemExit("Install the Google Cloud CLI and sign in first.")
    # Avoid cmd.exe interpreting delimiter characters on Windows.
    sdk = Path(executable).parent.parent / "lib" / "gcloud.py"
    command = [sys.executable, str(sdk)] if sdk.exists() else [executable]
    result = subprocess.run(command + list(args), capture_output=True, text=True)
    if result.returncode:
        raise SystemExit(result.stderr)
    return result.stdout


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    root = Path(__file__).resolve().parent.parent
    expected = json.loads((root / "docs/cloud-build-public-substitutions.json").read_text())
    trigger = json.loads(gcloud(
        "builds", "triggers", "describe", "32e2ba04-d441-4b35-a88b-fb92be3a0b70",
        "--project=umami-stream", "--format=json"))
    missing = [key for key, value in expected.items()
               if trigger.get("substitutions", {}).get(key) != value]
    if missing:
        raise SystemExit("Set the trigger substitutions before cleanup: " + ", ".join(missing))

    obsolete = {key.removeprefix("_") for key in expected}
    obsolete.update({"FIREBASE_PROJECT_ID", "FIREBASE_STORAGE_BUCKET"})
    service = json.loads(gcloud(
        "run", "services", "describe", "umami-watch", "--project=umami-stream",
        "--region=us-west1", "--format=json"))
    # Tagged revisions have callable URLs even with no percentage of default traffic.
    revisions = {t["revisionName"] for t in service["status"]["traffic"]
                 if t.get("percent", 0) or t.get("tag")}
    if not revisions:
        raise SystemExit("No serving revisions found; refusing cleanup.")
    for name in revisions:
        revision = json.loads(gcloud(
            "run", "revisions", "describe", name, "--project=umami-stream",
            "--region=us-west1", "--format=json"))
        spec = revision["spec"]
        references = set()
        for container in spec.get("containers", []):
            for env in container.get("env", []):
                ref = env.get("valueFrom", {}).get("secretKeyRef", {})
                if ref:
                    references.add(ref["name"])
        for volume in spec.get("volumes", []):
            if "secret" in volume:
                references.add(volume["secret"]["secretName"])
        if references & obsolete:
            raise SystemExit("Deploy the updated cloudbuild.yaml first; " + name
                             + " still uses: " + ", ".join(sorted(references & obsolete)))

    print("Serving revisions and trigger configuration passed migration checks.")
    print("Obsolete public secrets: " + ", ".join(sorted(obsolete)))
    print("Older revisions need the new environment settings when redeployed for rollback.")
    if not args.apply:
        print("Preview only. Use --apply to permanently delete these public secrets.")
        return
    for name in sorted(obsolete):
        gcloud("secrets", "delete", name, "--project=umami-stream", "--quiet")
        print("Deleted " + name)


if __name__ == "__main__":
    main()
