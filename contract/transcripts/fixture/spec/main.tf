# The stack the infra transcripts plan and apply. terraform_data is built into Terraform:
# no plugin download and no network.
resource "terraform_data" "note" {
  input = "one"
}
