const button = document.querySelector("#checkout");
const status = document.querySelector("#checkout-status");
let ready = false;

async function checkAvailability() {
  button.disabled = true;
  ready = false;
  try {
    const response = await fetch("/api/status");
    if (!response.ok) throw new Error("Availability check failed");
    ready = (await response.json()).available;
    status.textContent = ready ? "Secure checkout by Stripe." : "Checkout is currently closed.";
  } catch {
    status.textContent = "Couldn’t check availability. Refresh to try again.";
  }
  button.disabled = !ready;
}

button.addEventListener("click", async () => {
  if (button.disabled) return;
  button.disabled = true;
  status.textContent = "Opening Stripe Checkout…";
  try {
    const response = await fetch("/api/checkout", { method: "POST" });
    if (!response.ok) throw new Error("Checkout could not start");
    const { url } = await response.json();
    location.assign(url);
  } catch {
    status.textContent = "Couldn’t open checkout. Please try again.";
    button.disabled = false;
  }
});

window.addEventListener("pageshow", checkAvailability);
