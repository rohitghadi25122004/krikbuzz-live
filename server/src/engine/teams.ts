import type { Team } from '../../../shared/protocol.ts';

/** Fictional sides. `bowlers` lists the new-ball bowlers first: they also bowl at the death. */
export const DEMO_TEAMS: [Team, Team] = [
  {
    name: 'Mumbai Meteors', short: 'MUM',
    players: ['Aarav Deshpande', 'Kabir Sawantkar', 'Vihaan Kulkarni', 'Rudra Patankar', 'Ishaan Bhosekar', 'Neel Wagholkar', 'Omkar Jadhavrao', 'Tanish Gokhale', 'Yash Kelwadkar', 'Parth Lonkar', 'Sahil Mhatreya'],
    bowlers: ['Sahil Mhatreya', 'Parth Lonkar', 'Yash Kelwadkar', 'Tanish Gokhale', 'Omkar Jadhavrao', 'Neel Wagholkar'],
  },
  {
    name: 'Chennai Cyclones', short: 'CHE',
    players: ['Arvind Selvakumar', 'Pranav Ilango', 'Karthik Manivel', 'Surya Thangaraj', 'Dhruv Ramanujan', 'Naveen Elumalai', 'Vetri Annadurai', 'Harish Pandiyan', 'Gokul Sivaraman', 'Madhan Kathirvel', 'Ashwath Nedumaran'],
    bowlers: ['Ashwath Nedumaran', 'Madhan Kathirvel', 'Gokul Sivaraman', 'Harish Pandiyan', 'Vetri Annadurai', 'Naveen Elumalai'],
  },
];

export const FINAL_TEAMS: [Team, Team] = [
  {
    name: 'Jaipur Jackals', short: 'JAI',
    players: ['Devraj Rathore', 'Lakshya Shekhawat', 'Aditya Bhanwar', 'Veer Solankia', 'Raghav Mathuria', 'Kunal Chandawat', 'Hemant Rajpura', 'Manav Khichar', 'Tejas Godaraj', 'Jayesh Panwaria', 'Bhavesh Merta'],
    bowlers: ['Bhavesh Merta', 'Jayesh Panwaria', 'Tejas Godaraj', 'Manav Khichar', 'Hemant Rajpura', 'Kunal Chandawat'],
  },
  {
    name: 'Kolkata Comets', short: 'KOL',
    players: ['Arnab Chakladar', 'Rishi Bhaduri', 'Sayan Mukhuti', 'Debjit Lahiri', 'Anirban Sanyal', 'Soham Talukdar', 'Ritwik Ganguli', 'Pritam Haldar', 'Joydeep Maitra', 'Subho Karmakar', 'Tathagata Nandy'],
    bowlers: ['Tathagata Nandy', 'Subho Karmakar', 'Joydeep Maitra', 'Pritam Haldar', 'Ritwik Ganguli', 'Soham Talukdar'],
  },
];
