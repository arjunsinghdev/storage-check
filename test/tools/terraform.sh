#!/usr/bin/env bash
# Two people run "apply" on the same project at the same time. The state lock should stop the second one.
# Each adds one thing of their own to a project that already has something in it.
# Usage: terraform.sh terraform|tofu BUCKET
# With NEW_PROJECT=1 the project starts empty. Then the tool saves in another way, and another part gets lost.
set -euo pipefail
tool="$1" bucket="$2"
export AWS_ENDPOINT_URL_S3="$AWS_ENDPOINT_URL" TF_IN_AUTOMATION=1
"$tool" version | head -2
cd "$(mktemp -d)"
for who in base first second; do
  mkdir "$who"
  cat > "$who/main.tf" <<HCL
terraform {
  backend "s3" {
    bucket                      = "$bucket"
    key                         = "app.tfstate"
    region                      = "$AWS_REGION"
    use_lockfile                = true
    use_path_style              = true
    skip_credentials_validation = true
    skip_requesting_account_id  = true
    skip_metadata_api_check     = true
    skip_region_validation      = true
    skip_s3_checksum            = true
  }
}
HCL
  [ -n "${NEW_PROJECT:-}" ] || echo 'resource "terraform_data" "base" {}' >> "$who/main.tf"
  [ "$who" = base ] || cat >> "$who/main.tf" <<HCL
resource "terraform_data" "$who" {
  provisioner "local-exec" {
    command = "sleep 10"
  }
}
HCL
  "$tool" -chdir="$who" init -no-color -input=false > "$who/init.txt" 2>&1 || { cat "$who/init.txt"; exit 1; }
done
[ -n "${NEW_PROJECT:-}" ] || "$tool" -chdir=base apply -no-color -auto-approve | tail -1
"$tool" -chdir=first apply -no-color -auto-approve > first/apply.txt 2>&1 &
first=$!
sleep 5
second_result=worked
"$tool" -chdir=second apply -no-color -auto-approve > second/apply.txt 2>&1 || second_result=refused
first_result=worked
wait "$first" || first_result=failed
for who in first second; do echo "What the $who one was told:"; grep -E -A1 "Apply complete|Error" "$who/apply.txt" || tail -n 12 "$who/apply.txt"; done
if [ "$second_result" = refused ] && ! grep -q "acquiring the state lock" second/apply.txt; then echo "The second one failed for another reason"; exit 1; fi
echo "RESULT $tool: first $first_result, second $second_result while the first held the lock. Saved afterwards: $("$tool" -chdir=second state list -no-color | tr '\n' ' ')"
