# A stack whose apply always fails, part way: Terraform creates the resource, then the
# provisioner exits 7. For the transcript that shows what a failed apply looks like.
resource "terraform_data" "broken" {
  provisioner "local-exec" {
    command = "exit 7"
  }
}
