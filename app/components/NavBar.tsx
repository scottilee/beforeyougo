import { Link } from "react-router";
import { Menu } from "lucide-react";

import { Button } from "~/components/ui/button";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "~/components/ui/sheet";
import { DarkMode } from "~/components/DarkMode";
import { KettleIcon } from "~/components/BrandMark";
import { MERCHANT } from "~/lib/retention/plans";

type NavBarProps = {
  userId: string | null;
  role?: "subscriber" | "merchant" | null;
};

// Logged-out visitors see the store's sections; subscribers see their account.
const visitorLinks = [
  { to: "/#how", label: "How it works" },
  { to: "/pricing", label: "Pricing" },
  { to: "/#exit", label: "Cancelling" },
];
const subscriberLinks = [
  { to: "/home", label: "My subscription" },
  { to: "/pricing", label: "Plans" },
  { to: "/profile", label: "Profile" },
];

const linkClass = "text-foreground hover:text-brand focus:outline-none focus:text-brand";

export function NavBar({ userId, role }: NavBarProps) {
  const navLinks = userId
    ? role === "merchant"
      ? [...subscriberLinks, { to: "/merchant", label: "Merchant dashboard" }]
      : subscriberLinks
    : visitorLinks;
  return (
    <header className="w-full bg-background text-base">
      <nav className="mx-auto flex w-full max-w-[1120px] flex-wrap items-center justify-between gap-4 px-6 py-7 sm:px-8">
        <Link
          to="/"
          className="flex flex-none items-center gap-2.5 text-2xl font-semibold tracking-tight text-foreground focus:outline-none focus:opacity-80"
        >
          <KettleIcon />
          {MERCHANT.name}
        </Link>

        <div className="hidden items-center gap-6 sm:flex">
          {navLinks.map((link) => (
            <Link key={link.to} to={link.to} className={linkClass}>
              {link.label}
            </Link>
          ))}
          {userId ? (
            <form action="/logout" method="post">
              <Button type="submit" variant="outline-soft">
                Log out
              </Button>
            </form>
          ) : (
            <>
              <Link to="/login" className={linkClass}>
                Log in
              </Link>
              <Button asChild>
                <Link to="/pricing">Get your first bag</Link>
              </Button>
            </>
          )}
          <DarkMode />
        </div>

        {/* Mobile: hamburger with the same links */}
        <div className="flex items-center gap-2 sm:hidden">
          <Sheet>
            <SheetTrigger asChild>
              <Button variant="outline-soft" size="icon">
                <Menu className="size-5" />
                <span className="sr-only">Toggle navigation</span>
              </Button>
            </SheetTrigger>
            <SheetContent side="left">
              <SheetHeader>
                <SheetTitle className="flex items-center gap-2">
                  <KettleIcon className="size-6" /> {MERCHANT.name}
                </SheetTitle>
              </SheetHeader>
              <nav className="flex flex-col gap-4 px-4 pt-4">
                {navLinks.map((link) => (
                  <Link key={link.to} to={link.to} className={linkClass}>
                    {link.label}
                  </Link>
                ))}
                {userId ? (
                  <form action="/logout" method="post">
                    <Button type="submit" variant="outline-soft" className="w-full">
                      Log out
                    </Button>
                  </form>
                ) : (
                  <>
                    <Link to="/login" className={linkClass}>
                      Log in
                    </Link>
                    <Button asChild>
                      <Link to="/pricing">Get your first bag</Link>
                    </Button>
                  </>
                )}
              </nav>
            </SheetContent>
          </Sheet>
          <DarkMode />
        </div>
      </nav>
    </header>
  );
}
