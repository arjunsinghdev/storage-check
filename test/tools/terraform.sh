#!/usr/bin/env bash
# Two people run "apply" on the same project at the same time. The state lock should stop the second one.
# Usage: terraform.sh terraform|tofu BUCKET
set -euo pipefail
tool="$1" bucket="$2"
export AWS_ENDPOINT_URL_S3="$AWS_ENDPOINT_URL" TF_IN_AUTOMATION=1
"$tool" version | head -1
cd "$(mktemp -d)"
for who in first second; do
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
resource "terraform_data" "$who" {
  provisioner "local-exec" {
    command = "sleep 10"
  }
}
HCL
  "$tool" -chdir="$who" init -no-color -input=false > "$who/init.txt" 2>&1 || { cat "$who/init.txt"; exit 1; }
done
"$tool" -chdir=first apply -no-color -auto-approve > first/apply.txt 2>&1 &
first=$!
sleep 5
second_result=worked
"$tool" -chdir=second apply -no-color -auto-approve > second/apply.txt 2>&1 || second_result=refused
first_result=worked
wait "$first" || first_result=failed
tail -n 12 first/apply.txt second/apply.txt
if [ "$second_result" = refused ] && ! grep -q "acquiring the state lock" second/apply.txt; then echo "The second one failed for another reason"; exit 1; fi
echo "Resources in the saved state afterwards:"
"$tool" -chdir=second state list -no-color
echo "RESULT $tool: first $first_result, second $second_result while the first held the lock"
